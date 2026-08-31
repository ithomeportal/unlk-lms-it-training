import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { query, queryOne } from '@/lib/db';
import {
  LEAVE_COALESCE_MS,
  MAX_WARNINGS,
  lockoutHoursFor,
  lockoutExpiry,
  restartOutcome,
  isAttemptExpired,
  secondsRemaining,
  type EndedReason,
  type LockoutReason,
} from '@/lib/quiz-integrity';

interface LockoutRow {
  offense_number: number;
  reason: string;
  locked_until: string;
}

interface ActiveLockout {
  lockedUntil: string;
  offenseNumber: number;
  hours: number;
  reason: string;
}

/**
 * The learner's live block on this quiz, or null. Asks the database for "still
 * in force" rather than comparing in JS, so a clock skew between the Vercel
 * function and Postgres cannot hand out a free attempt.
 */
async function getActiveLockout(userId: string, quizId: string): Promise<ActiveLockout | null> {
  const row = await queryOne<LockoutRow>(`
    SELECT offense_number, reason, locked_until
      FROM quiz_lockouts
     WHERE user_id = $1 AND quiz_id = $2 AND locked_until > NOW()
     ORDER BY locked_until DESC
     LIMIT 1
  `, [userId, quizId]);

  if (!row) return null;

  return {
    lockedUntil: new Date(row.locked_until).toISOString(),
    offenseNumber: row.offense_number,
    hours: lockoutHoursFor(row.offense_number),
    reason: row.reason,
  };
}

/**
 * Append an offence to the ledger and return the block it bought.
 *
 * The offence number is `count so far + 1` for this (learner, quiz), and the
 * duration comes from lockoutHoursFor() — never from a number written here, so
 * the countdown the learner sees and the refusal the server issues cannot drift.
 */
async function recordLockout(
  userId: string,
  quizId: string,
  attemptId: string | null,
  reason: LockoutReason
): Promise<ActiveLockout> {
  const prior = await queryOne<{ count: string }>(
    'SELECT COUNT(*) as count FROM quiz_lockouts WHERE user_id = $1 AND quiz_id = $2',
    [userId, quizId]
  );

  const offenseNumber = Number(prior?.count || 0) + 1;
  const lockedUntil = lockoutExpiry(new Date(), offenseNumber);

  await query(`
    INSERT INTO quiz_lockouts (user_id, quiz_id, attempt_id, offense_number, reason, locked_until)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, [userId, quizId, attemptId, offenseNumber, reason, lockedUntil.toISOString()]);

  return {
    lockedUntil: lockedUntil.toISOString(),
    offenseNumber,
    hours: lockoutHoursFor(offenseNumber),
    reason,
  };
}

/** 403 body for a learner who is currently blocked. */
function lockedResponse(lockout: ActiveLockout) {
  return NextResponse.json({
    error: `You are blocked from this quiz for ${lockout.hours} hours because you left the test window.`,
    lockout,
  }, { status: 403 });
}

/** Create a fresh attempt and hand back its questions. */
async function startAttempt(quizId: string, userId: string, timeLimitMinutes: number) {
  const attempt = await query<{ id: string; started_at: string }>(`
    INSERT INTO quiz_attempts (quiz_id, user_id, status)
    VALUES ($1, $2, 'in_progress')
    RETURNING *
  `, [quizId, userId]);

  const questions = await query<{
    id: string;
    question: string;
    question_type: string;
    options: string | string[];
    points: number;
    sort_order: number;
  }>(`
    SELECT id, question, question_type, options, points, sort_order
      FROM quiz_questions
     WHERE quiz_id = $1
     ORDER BY sort_order
  `, [quizId]);

  return NextResponse.json({
    attempt: attempt[0],
    questions: questions.map(q => ({
      ...q,
      options: typeof q.options === 'string' ? JSON.parse(q.options) : q.options,
    })),
    timeLimit: timeLimitMinutes,
  });
}

// Get quiz info for taking (without correct answers)
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;

    const quiz = await queryOne<{
      id: string;
      title: string;
      description: string | null;
      time_limit_minutes: number;
      passing_score: number;
      is_active: boolean;
      course_id: string;
      course_title: string;
      course_slug: string;
    }>(`
      SELECT
        q.id, q.title, q.description, q.time_limit_minutes, q.passing_score, q.is_active,
        c.id as course_id, c.title as course_title, c.slug as course_slug
      FROM quizzes q
      JOIN courses c ON c.id = q.course_id
      WHERE q.id = $1
    `, [id]);

    if (!quiz) {
      return NextResponse.json({ error: 'Quiz not found' }, { status: 404 });
    }

    if (!quiz.is_active) {
      return NextResponse.json({ error: 'Quiz is not available' }, { status: 403 });
    }

    // Check if user is enrolled in the course
    const enrollment = await queryOne<{ id: string }>(
      'SELECT id FROM enrollments WHERE user_id = $1 AND course_id = $2',
      [user.id, quiz.course_id]
    );

    if (!enrollment) {
      return NextResponse.json({ error: 'You must be enrolled in this course' }, { status: 403 });
    }

    // Get question count (not the questions themselves yet)
    const questionCount = await queryOne<{ count: string }>(
      'SELECT COUNT(*) as count FROM quiz_questions WHERE quiz_id = $1',
      [id]
    );

    // Check for existing in-progress attempt
    const existingAttempt = await queryOne<{
      id: string;
      started_at: string;
      integrity_warnings: number;
    }>(`
      SELECT id, started_at, integrity_warnings
      FROM quiz_attempts
      WHERE quiz_id = $1 AND user_id = $2 AND status = 'in_progress'
      ORDER BY started_at DESC
      LIMIT 1
    `, [id, user.id]);

    // Get user's best score
    const bestAttempt = await queryOne<{
      score: string;
      passed: boolean;
      submitted_at: string;
    }>(`
      SELECT score, passed, submitted_at
      FROM quiz_attempts
      WHERE quiz_id = $1 AND user_id = $2 AND status = 'completed'
      ORDER BY score DESC
      LIMIT 1
    `, [id, user.id]);

    const now = new Date();
    const lockout = await getActiveLockout(user.id, id);

    return NextResponse.json({
      quiz: {
        ...quiz,
        questionCount: Number(questionCount?.count || 0)
      },
      existingAttempt: existingAttempt ? {
        id: existingAttempt.id,
        startedAt: existingAttempt.started_at,
        integrityWarnings: existingAttempt.integrity_warnings,
        // An attempt whose own clock has run out is dead: restarting it is free.
        // One still inside its window means walking out of a live test.
        expired: isAttemptExpired(existingAttempt.started_at, quiz.time_limit_minutes, now),
        secondsRemaining: secondsRemaining(existingAttempt.started_at, quiz.time_limit_minutes, now),
        restartPenalized: restartOutcome(
          existingAttempt.started_at, quiz.time_limit_minutes, now
        ).penalize,
      } : null,
      bestAttempt: bestAttempt ? {
        score: parseFloat(bestAttempt.score),
        passed: bestAttempt.passed,
        submittedAt: bestAttempt.submitted_at
      } : null,
      lockout,
    });
  } catch (error) {
    console.error('Get quiz error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// Start a new quiz attempt, or abandon a stranded one and start over
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    const { action } = await request.json();

    if (action !== 'start' && action !== 'restart') {
      return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
    }

    // Get quiz
    const quiz = await queryOne<{
      id: string;
      course_id: string;
      time_limit_minutes: number;
    }>(`
      SELECT q.*, c.id as course_id
      FROM quizzes q
      JOIN courses c ON c.id = q.course_id
      WHERE q.id = $1 AND q.is_active = true
    `, [id]);

    if (!quiz) {
      return NextResponse.json({ error: 'Quiz not available' }, { status: 404 });
    }

    // Check enrollment
    const enrollment = await queryOne<{ id: string }>(
      'SELECT id FROM enrollments WHERE user_id = $1 AND course_id = $2',
      [user.id, quiz.course_id]
    );

    if (!enrollment) {
      return NextResponse.json({ error: 'Not enrolled in course' }, { status: 403 });
    }

    // A live block outranks everything below it.
    const lockout = await getActiveLockout(user.id, id);
    if (lockout) {
      return lockedResponse(lockout);
    }

    // Check for existing in-progress attempt
    const existingAttempt = await queryOne<{ id: string; started_at: string }>(`
      SELECT id, started_at FROM quiz_attempts
      WHERE quiz_id = $1 AND user_id = $2 AND status = 'in_progress'
      ORDER BY started_at DESC
      LIMIT 1
    `, [id, user.id]);

    if (action === 'start') {
      if (existingAttempt) {
        // Not a dead end any more: the client offers Start Over from here.
        const outcome = restartOutcome(
          existingAttempt.started_at, quiz.time_limit_minutes, new Date()
        );
        return NextResponse.json({
          error: 'You already have an in-progress attempt',
          attemptId: existingAttempt.id,
          canRestart: true,
          restartPenalized: outcome.penalize,
        }, { status: 400 });
      }

      return startAttempt(id, user.id, quiz.time_limit_minutes);
    }

    // action === 'restart'
    if (!existingAttempt) {
      // Nothing to abandon — treat as a plain start rather than erroring, so a
      // double-click or a stale tab cannot strand the learner all over again.
      return startAttempt(id, user.id, quiz.time_limit_minutes);
    }

    const outcome = restartOutcome(
      existingAttempt.started_at, quiz.time_limit_minutes, new Date()
    );

    // Close the old attempt either way. Claiming it with `status = 'in_progress'`
    // in the WHERE makes two racing restarts abandon it exactly once.
    const abandoned = await query<{ id: string }>(`
      UPDATE quiz_attempts
         SET status = 'abandoned', ended_reason = $2
       WHERE id = $1 AND status = 'in_progress'
       RETURNING id
    `, [existingAttempt.id, outcome.endedReason]);

    if (outcome.penalize && abandoned.length > 0) {
      // Walked out of a live test: block first, start later.
      const applied = await recordLockout(user.id, id, existingAttempt.id, 'abandoned_restart');
      return lockedResponse(applied);
    }

    return startAttempt(id, user.id, quiz.time_limit_minutes);
  } catch (error) {
    console.error('Start quiz error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// Submit quiz or record integrity warning
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    const { action, attemptId, answers, integrityFlag } = await request.json();

    // Verify attempt belongs to user
    const attempt = await queryOne<{
      quiz_id: string;
      started_at: string;
      passing_score: number;
      time_limit_minutes: number;
      status: string;
      integrity_warnings: number;
      integrity_flags: Array<{ type: string; timestamp: string }> | null;
    }>(`
      SELECT qa.*, q.passing_score, q.time_limit_minutes
      FROM quiz_attempts qa
      JOIN quizzes q ON q.id = qa.quiz_id
      WHERE qa.id = $1 AND qa.user_id = $2 AND qa.quiz_id = $3
    `, [attemptId, user.id, id]);

    if (!attempt) {
      return NextResponse.json({ error: 'Attempt not found' }, { status: 404 });
    }

    if (attempt.status !== 'in_progress') {
      return NextResponse.json({ error: 'Quiz already submitted' }, { status: 400 });
    }

    // Handle integrity warning
    if (action === 'integrity_warning') {
      const now = new Date();
      const flag = { type: integrityFlag, timestamp: now.toISOString() };

      // ONE leave = ONE warning.
      //
      // A single tab switch fires visibilitychange AND blur, so two requests can
      // land milliseconds apart. This one statement both increments and dedupes:
      // the row is locked for the first writer, and under READ COMMITTED the
      // second re-checks this WHERE against the updated row, sees the flag just
      // appended, and matches zero rows.
      //
      // The timestamps compare as TEXT on purpose — every flag is written by
      // toISOString(), a fixed-width UTC format that sorts lexicographically
      // exactly as it sorts chronologically. Casting to timestamptz would make a
      // single malformed flag throw and 500 the whole quiz.
      const cutoff = new Date(now.getTime() - LEAVE_COALESCE_MS).toISOString();

      const counted = await query<{ integrity_warnings: number }>(`
        UPDATE quiz_attempts
           SET integrity_warnings = COALESCE(integrity_warnings, 0) + 1,
               integrity_flags = COALESCE(integrity_flags, '[]'::jsonb) || $2::jsonb
         WHERE id = $1
           AND status = 'in_progress'
           AND (
                COALESCE(jsonb_array_length(integrity_flags), 0) = 0
             OR COALESCE(integrity_flags -> -1 ->> 'timestamp', '') <= $3
           )
         RETURNING integrity_warnings
      `, [attemptId, JSON.stringify([flag]), cutoff]);

      if (counted.length === 0) {
        // The twin signal of a leave already counted. Report the standing total
        // so the client stays in step, but charge nothing for it.
        return NextResponse.json({
          warnings: attempt.integrity_warnings,
          coalesced: true,
          message: 'Duplicate signal for a leave already recorded.',
        });
      }

      const newWarnings = counted[0].integrity_warnings;

      // Auto-submit and block on the final warning
      if (newWarnings >= MAX_WARNINGS) {
        return submitQuiz(
          attemptId, attempt, answers || {}, true, user.id, id
        );
      }

      return NextResponse.json({
        warnings: newWarnings,
        warningsAllowed: MAX_WARNINGS,
        message:
          'Warning: leaving the quiz window is not allowed. Leave again and your quiz '
          + `is submitted as-is and you are blocked for ${lockoutHoursFor(1)} hours.`,
      });
    }

    // Handle submit
    if (action === 'submit') {
      return submitQuiz(attemptId, attempt, answers, false, user.id, id);
    }

    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  } catch (error) {
    console.error('Quiz action error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

async function submitQuiz(
  attemptId: string,
  attempt: { quiz_id: string; started_at: string; passing_score: number },
  answers: Record<string, number[]>,
  autoSubmitted: boolean,
  userId: string,
  quizId: string
) {
  // Get all questions with correct answers
  const questions = await query<{
    id: string;
    correct_answer: string | number[];
    points: number;
  }>(`
    SELECT id, correct_answer, points
    FROM quiz_questions
    WHERE quiz_id = $1
  `, [attempt.quiz_id]);

  let totalScore = 0;
  let totalPoints = 0;
  let correctCount = 0;

  // Grade in memory first — nothing is written until the attempt is claimed,
  // so a double submit cannot duplicate a single answer row.
  const graded: Array<{ questionId: string; userAnswer: number[]; isCorrect: boolean; points: number }> = [];

  for (const q of questions) {
    totalPoints += q.points;
    const userAnswer = answers[q.id] || [];
    const correctAnswer = typeof q.correct_answer === 'string'
      ? JSON.parse(q.correct_answer)
      : q.correct_answer;

    // Correct = every right option selected and no wrong one
    const isCorrect =
      userAnswer.length === correctAnswer.length &&
      userAnswer.every((a: number) => correctAnswer.includes(a)) &&
      correctAnswer.every((a: number) => userAnswer.includes(a));

    const pointsEarned = isCorrect ? q.points : 0;
    totalScore += pointsEarned;
    if (isCorrect) correctCount++;

    graded.push({ questionId: q.id, userAnswer, isCorrect, points: pointsEarned });
  }

  // Calculate percentage score
  const percentageScore = totalPoints > 0 ? (totalScore / totalPoints) * 100 : 0;
  const passed = percentageScore >= attempt.passing_score;

  // Calculate time spent
  const startedAt = new Date(attempt.started_at);
  const timeSpentSeconds = Math.floor((Date.now() - startedAt.getTime()) / 1000);

  const endedReason: EndedReason = autoSubmitted ? 'auto_submitted_integrity' : 'submitted';

  // Claim the attempt. `AND status = 'in_progress'` makes this the single point
  // at which an attempt ends — a second submit (a retried request, or a manual
  // submit racing the auto-submit) matches nothing and writes nothing.
  const claimed = await query<{ id: string }>(`
    UPDATE quiz_attempts
       SET status = 'completed',
           submitted_at = NOW(),
           score = $1,
           passed = $2,
           time_spent_seconds = $3,
           ended_reason = $5
     WHERE id = $4 AND status = 'in_progress'
     RETURNING id
  `, [percentageScore, passed, timeSpentSeconds, attemptId, endedReason]);

  if (claimed.length === 0) {
    return NextResponse.json({ error: 'Quiz already submitted' }, { status: 400 });
  }

  for (const g of graded) {
    await query(`
      INSERT INTO quiz_answers (attempt_id, question_id, selected_options, is_correct, points_earned)
      VALUES ($1, $2, $3, $4, $5)
    `, [attemptId, g.questionId, JSON.stringify(g.userAnswer), g.isCorrect, g.points]);
  }

  // Only the claiming request records the block, so a retry cannot stack a
  // second offence onto one violation.
  let lockout: ActiveLockout | null = null;
  if (autoSubmitted) {
    lockout = await recordLockout(userId, quizId, attemptId, 'auto_submitted_integrity');
  }

  return NextResponse.json({
    submitted: true,
    autoSubmitted,
    score: Math.round(percentageScore * 100) / 100,
    passed,
    passingScore: attempt.passing_score,
    timeSpentSeconds,
    totalQuestions: questions.length,
    correctAnswers: correctCount,
    lockout,
  });
}
