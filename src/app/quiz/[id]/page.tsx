'use client';

import { useState, useEffect, useCallback, useRef, use } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  LEAVE_COALESCE_MS,
  FIRST_OFFENSE_HOURS,
  REPEAT_OFFENSE_HOURS,
  formatLockoutRemaining,
  isLockoutActive,
} from '@/lib/quiz-integrity';

interface Question {
  id: string;
  question: string;
  question_type: string;
  options: string[];
  points: number;
  sort_order: number;
}

interface QuizInfo {
  id: string;
  title: string;
  description: string | null;
  time_limit_minutes: number;
  passing_score: number;
  course_title: string;
  course_slug: string;
  questionCount: number;
}

interface Attempt {
  id: string;
  started_at: string;
  integrityWarnings: number;
}

/** The stranded attempt a learner is being offered a way out of. */
interface ExistingAttempt {
  id: string;
  startedAt: string;
  integrityWarnings: number;
  expired: boolean;
  secondsRemaining: number;
  restartPenalized: boolean;
}

interface Lockout {
  lockedUntil: string;
  offenseNumber: number;
  hours: number;
  reason: string;
}

interface Result {
  score: number;
  passed: boolean;
  passingScore: number;
  timeSpentSeconds: number;
  totalQuestions: number;
  correctAnswers: number;
  autoSubmitted?: boolean;
  lockout?: Lockout | null;
}

export default function QuizPage({ params }: { params: Promise<{ id: string }> }) {
  const resolvedParams = use(params);
  const router = useRouter();
  const [quiz, setQuiz] = useState<QuizInfo | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [existingAttempt, setExistingAttempt] = useState<ExistingAttempt | null>(null);
  const [lockout, setLockout] = useState<Lockout | null>(null);
  const [answers, setAnswers] = useState<Record<string, number[]>>({});
  const [currentQuestion, setCurrentQuestion] = useState(0);
  const [timeLeft, setTimeLeft] = useState(0);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [warningDialogOpen, setWarningDialogOpen] = useState(false);
  const [warningCount, setWarningCount] = useState(0);
  const [phase, setPhase] = useState<'intro' | 'quiz' | 'result'>('intro');
  const [nowTick, setNowTick] = useState(() => Date.now());

  // The auto-submit path used to post a STALE `answers` — the listener captured
  // the empty object from the render that registered it, so every one of the 31
  // attempts auto-submitted in production scored 0 with no answers recorded, no
  // matter how much of the quiz the learner had finished. A ref always holds the
  // live set, for both the integrity auto-submit and the timer expiry.
  const answersRef = useRef<Record<string, number[]>>({});
  useEffect(() => { answersRef.current = answers; }, [answers]);

  const attemptRef = useRef<Attempt | null>(null);
  useEffect(() => { attemptRef.current = attempt; }, [attempt]);

  // One leave = one warning. A single tab switch fires visibilitychange AND
  // blur; both are coalesced here and again on the server.
  const lastLeaveRef = useRef(0);
  const reportingRef = useRef(false);

  useEffect(() => {
    fetchQuiz();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedParams.id]);

  // Ticks the lockout countdown, and releases the learner the moment it expires.
  useEffect(() => {
    if (!lockout) return;

    const timer = setInterval(() => {
      const now = Date.now();
      setNowTick(now);
      if (!isLockoutActive(lockout.lockedUntil, new Date(now))) {
        setLockout(null);
        fetchQuiz();
      }
    }, 1000);

    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lockout]);

  const handleSubmit = useCallback(async (isAutoSubmit = false) => {
    const current = attemptRef.current;
    if (!current || submitting) return;

    setSubmitting(true);
    try {
      const res = await fetch(`/api/quizzes/${resolvedParams.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'submit',
          attemptId: current.id,
          answers: answersRef.current
        })
      });

      const data = await res.json();
      if (res.ok) {
        setResult({ ...data, autoSubmitted: isAutoSubmit });
        setPhase('result');
      } else {
        setResult(null);
        console.error('Failed to submit quiz:', data.error);
      }
    } catch (error) {
      console.error('Failed to submit quiz:', error);
    } finally {
      setSubmitting(false);
    }
  }, [submitting, resolvedParams.id]);

  // Timer effect
  useEffect(() => {
    if (phase !== 'quiz' || timeLeft <= 0) return;

    const timer = setInterval(() => {
      setTimeLeft(prev => {
        if (prev <= 1) {
          handleSubmit(true);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [phase, timeLeft, handleSubmit]);

  const reportIntegrityWarning = useCallback(async (type: string) => {
    const current = attemptRef.current;
    if (!current) return;

    reportingRef.current = true;
    try {
      const res = await fetch(`/api/quizzes/${resolvedParams.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'integrity_warning',
          attemptId: current.id,
          integrityFlag: type,
          answers: answersRef.current
        })
      });

      const data = await res.json();

      if (data.submitted) {
        setResult({ ...data, autoSubmitted: true });
        setPhase('result');
        return;
      }

      if (typeof data.warnings === 'number') {
        setWarningCount(data.warnings);
        if (!data.coalesced) setWarningDialogOpen(true);
      }
    } catch (error) {
      console.error('Failed to report integrity warning:', error);
    } finally {
      reportingRef.current = false;
    }
  }, [resolvedParams.id]);

  /** Debounces the twin signals of a single leave into one reported warning. */
  const signalLeave = useCallback((type: string) => {
    const now = Date.now();
    if (reportingRef.current) return;
    if (now - lastLeaveRef.current < LEAVE_COALESCE_MS) return;
    lastLeaveRef.current = now;
    reportIntegrityWarning(type);
  }, [reportIntegrityWarning]);

  // Focus detection effect
  useEffect(() => {
    if (phase !== 'quiz') return;

    const handleVisibilityChange = () => {
      if (document.hidden) signalLeave('tab_hidden');
    };

    // `blur` also fires when focus moves to an element INSIDE the document (an
    // embed, the browser's own UI). Deferring one tick lets hasFocus() settle,
    // so only a real departure from the window is charged.
    let blurTimer: ReturnType<typeof setTimeout> | null = null;
    const handleBlur = () => {
      blurTimer = setTimeout(() => {
        if (!document.hasFocus()) signalLeave('window_blur');
      }, 0);
    };

    // Closing or navigating away mid-quiz is exactly what the block punishes;
    // the browser prompt is the last chance to stop it happening by accident.
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      if (blurTimer) clearTimeout(blurTimer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [phase, signalLeave]);

  async function fetchQuiz() {
    try {
      const res = await fetch(`/api/quizzes/${resolvedParams.id}`);
      if (!res.ok) {
        router.push('/courses');
        return;
      }
      const data = await res.json();
      setQuiz(data.quiz);
      setExistingAttempt(data.existingAttempt || null);
      setLockout(data.lockout || null);

      if (data.existingAttempt) {
        setWarningCount(data.existingAttempt.integrityWarnings);
      }
    } catch (error) {
      console.error('Failed to fetch quiz:', error);
    } finally {
      setLoading(false);
    }
  }

  /** Begin the quiz, or abandon a stranded attempt and begin a fresh one. */
  async function beginAttempt(action: 'start' | 'restart') {
    setStarting(true);
    try {
      const res = await fetch(`/api/quizzes/${resolvedParams.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action })
      });

      const data = await res.json();

      if (!res.ok) {
        // No native alert() here any more — that dialog's only button was OK,
        // which is what stranded five learners for months.
        if (data.lockout) {
          setLockout(data.lockout);
          setExistingAttempt(null);
        } else {
          await fetchQuiz();
        }
        return;
      }

      setAttempt(data.attempt);
      attemptRef.current = data.attempt;
      setQuestions(data.questions);
      setAnswers({});
      answersRef.current = {};
      setCurrentQuestion(0);
      setWarningCount(0);
      lastLeaveRef.current = Date.now();
      setTimeLeft(data.timeLimit * 60);
      setExistingAttempt(null);
      setPhase('quiz');
    } catch (error) {
      console.error('Failed to start quiz:', error);
    } finally {
      setStarting(false);
    }
  }

  function isMultipleChoice(questionType: string): boolean {
    return questionType === 'multiple' || questionType === 'multiple_choice';
  }

  function handleAnswerSelect(questionId: string, optionIndex: number, isMultiple: boolean) {
    setAnswers(prev => {
      const current = prev[questionId] || [];
      if (isMultiple) {
        if (current.includes(optionIndex)) {
          return { ...prev, [questionId]: current.filter(i => i !== optionIndex) };
        }
        return { ...prev, [questionId]: [...current, optionIndex] };
      }
      return { ...prev, [questionId]: [optionIndex] };
    });
  }

  function formatTime(seconds: number): string {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-muted-foreground">Loading quiz...</div>
      </div>
    );
  }

  if (!quiz) {
    return null;
  }

  /** The rules panel. Deliberately blunt: the penalty is hours, not a scolding. */
  const rulesPanel = (
    <div className="bg-red-50 dark:bg-red-950/30 border-2 border-red-300 dark:border-red-800 rounded-lg p-4 text-sm">
      <p className="font-bold text-red-800 dark:text-red-200 mb-2">
        Stay in this window until you submit
      </p>
      <p className="text-red-700 dark:text-red-300 mb-3">
        Do not switch tabs, open another window, minimise the browser, or click
        anything outside this test — for any reason. Leaving is detected.
      </p>
      <ul className="list-disc list-inside text-red-700 dark:text-red-300 space-y-1">
        <li><strong>Leave once</strong> — you get one warning.</li>
        <li>
          <strong>Leave twice</strong> — your quiz is submitted exactly as it
          stands, and you are <strong>blocked for {FIRST_OFFENSE_HOURS} hours</strong>.
        </li>
        <li>
          <strong>Every time after that</strong> — blocked for{' '}
          <strong>{REPEAT_OFFENSE_HOURS} hours</strong>.
        </li>
        <li>The {quiz.time_limit_minutes}-minute timer starts the moment you begin and does not pause.</li>
      </ul>
    </div>
  );

  // Intro phase
  if (phase === 'intro') {
    const lockedUntil = lockout?.lockedUntil;
    const isLocked = !!lockedUntil && isLockoutActive(lockedUntil, new Date(nowTick));

    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-4">
        <Card className="max-w-lg w-full">
          <CardHeader className="text-center">
            <CardTitle className="text-2xl">{quiz.title}</CardTitle>
            <CardDescription>{quiz.course_title}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {quiz.description && !isLocked && (
              <p className="text-muted-foreground">{quiz.description}</p>
            )}

            {isLocked ? (
              /* Blocked: no way to start, and the wait is stated exactly. */
              <div className="space-y-6">
                <div className="bg-red-50 dark:bg-red-950/30 border-2 border-red-300 dark:border-red-800 rounded-lg p-5 text-center">
                  <div className="text-4xl mb-3">🔒</div>
                  <p className="font-bold text-red-800 dark:text-red-200 text-lg mb-2">
                    Quiz blocked for {lockout!.hours} hours
                  </p>
                  <p className="text-red-700 dark:text-red-300 text-sm mb-4">
                    You left the test window during your attempt. This was
                    {lockout!.offenseNumber === 1 ? ' your first time' : ` time ${lockout!.offenseNumber}`},
                    so the block is {lockout!.hours} hours.
                    {lockout!.offenseNumber === 1 && ` If it happens again, the block is ${REPEAT_OFFENSE_HOURS} hours.`}
                  </p>
                  <div className="bg-background/60 rounded-md py-3">
                    <div className="text-xs uppercase tracking-wide text-red-700 dark:text-red-300 mb-1">
                      You can try again in
                    </div>
                    <div className="text-2xl font-bold font-mono text-red-800 dark:text-red-200">
                      {formatLockoutRemaining(lockedUntil!, new Date(nowTick))}
                    </div>
                    <div className="text-xs text-red-700/80 dark:text-red-300/80 mt-1">
                      {new Date(lockedUntil!).toLocaleString()}
                    </div>
                  </div>
                </div>

                <Link href={`/courses/${quiz.course_slug}`}>
                  <Button variant="outline" className="w-full">
                    Back to Course
                  </Button>
                </Link>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-4 text-sm">
                  <div className="p-3 bg-muted rounded-lg text-center">
                    <div className="font-medium">{quiz.questionCount}</div>
                    <div className="text-muted-foreground">Questions</div>
                  </div>
                  <div className="p-3 bg-muted rounded-lg text-center">
                    <div className="font-medium">{quiz.time_limit_minutes} min</div>
                    <div className="text-muted-foreground">Time Limit</div>
                  </div>
                  <div className="p-3 bg-muted rounded-lg text-center">
                    <div className="font-medium">{quiz.passing_score}%</div>
                    <div className="text-muted-foreground">Passing Score</div>
                  </div>
                  <div className="p-3 bg-muted rounded-lg text-center">
                    <div className="font-medium">100</div>
                    <div className="text-muted-foreground">Total Points</div>
                  </div>
                </div>

                {rulesPanel}

                {existingAttempt ? (
                  /* The way out of the old dead end: the button lives IN the message. */
                  <div className="bg-amber-50 dark:bg-amber-950/30 border-2 border-amber-300 dark:border-amber-800 rounded-lg p-4 space-y-3">
                    <p className="font-bold text-amber-800 dark:text-amber-200">
                      You have an unfinished attempt
                    </p>
                    <p className="text-sm text-amber-700 dark:text-amber-300">
                      You started this quiz on{' '}
                      {new Date(existingAttempt.startedAt).toLocaleString()} and left
                      before submitting.
                      {existingAttempt.expired
                        ? ' Its time limit has already run out, so that attempt cannot be continued.'
                        : ` It still has ${formatTime(existingAttempt.secondsRemaining)} left on its timer.`}
                    </p>
                    <p className="text-sm text-amber-700 dark:text-amber-300">
                      Starting over discards it and gives you a fresh{' '}
                      {quiz.time_limit_minutes}-minute attempt.
                      {existingAttempt.restartPenalized && (
                        <>
                          {' '}
                          <strong>
                            Because that attempt is still running, starting over counts
                            as leaving the test — you will be blocked for{' '}
                            {FIRST_OFFENSE_HOURS} hours before the new attempt can begin.
                          </strong>
                        </>
                      )}
                    </p>
                    <Button
                      onClick={() => beginAttempt('restart')}
                      disabled={starting}
                      className="w-full"
                      size="lg"
                      variant={existingAttempt.restartPenalized ? 'destructive' : 'default'}
                    >
                      {starting ? 'Starting over...' : 'Start Over'}
                    </Button>
                  </div>
                ) : (
                  <Button
                    onClick={() => beginAttempt('start')}
                    disabled={starting}
                    className="w-full"
                    size="lg"
                  >
                    {starting ? 'Starting...' : 'Start Quiz'}
                  </Button>
                )}

                <Link href={`/courses/${quiz.course_slug}`}>
                  <Button variant="ghost" className="w-full">
                    Back to Course
                  </Button>
                </Link>
              </>
            )}
          </CardContent>
        </Card>
      </div>
    );
  }

  // Result phase
  if (phase === 'result' && result) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-4">
        <Card className="max-w-lg w-full">
          <CardHeader className="text-center">
            <div className={`text-6xl mb-4 ${result.passed ? 'text-green-500' : 'text-red-500'}`}>
              {result.passed ? '🎉' : '😔'}
            </div>
            <CardTitle className="text-2xl">
              {result.passed ? 'Congratulations!' : 'Quiz Not Passed'}
            </CardTitle>
            <CardDescription>
              {result.autoSubmitted && (
                <Badge variant="destructive" className="mb-2">Auto-submitted</Badge>
              )}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="text-center">
              <div className="text-5xl font-bold mb-2">
                {Math.round(result.score)}%
              </div>
              <div className="text-muted-foreground">
                Passing score: {result.passingScore}%
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4 text-sm">
              <div className="p-3 bg-muted rounded-lg text-center">
                <div className="font-medium">{result.correctAnswers}/{result.totalQuestions}</div>
                <div className="text-muted-foreground">Correct Answers</div>
              </div>
              <div className="p-3 bg-muted rounded-lg text-center">
                <div className="font-medium">
                  {Math.floor(result.timeSpentSeconds / 60)}:{(result.timeSpentSeconds % 60).toString().padStart(2, '0')}
                </div>
                <div className="text-muted-foreground">Time Taken</div>
              </div>
            </div>

            {result.lockout && (
              <div className="bg-red-50 dark:bg-red-950/30 border-2 border-red-300 dark:border-red-800 rounded-lg p-4 text-sm text-center">
                <p className="font-bold text-red-800 dark:text-red-200 mb-1">
                  Submitted early because you left the test window
                </p>
                <p className="text-red-700 dark:text-red-300">
                  You are blocked from this quiz for <strong>{result.lockout.hours} hours</strong> —
                  until {new Date(result.lockout.lockedUntil).toLocaleString()}.
                  {result.lockout.offenseNumber === 1
                    ? ` A second time costs ${REPEAT_OFFENSE_HOURS} hours.`
                    : ''}
                </p>
              </div>
            )}

            <div className="space-y-2">
              <Link href={`/courses/${quiz.course_slug}`}>
                <Button className="w-full">Back to Course</Button>
              </Link>
              {!result.passed && !result.lockout && (
                <Button variant="outline" className="w-full" onClick={() => window.location.reload()}>
                  Try Again
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Quiz phase
  const question = questions[currentQuestion];
  const answeredCount = Object.keys(answers).length;
  const progress = ((currentQuestion + 1) / questions.length) * 100;
  const isTimeWarning = timeLeft < 300; // Less than 5 minutes

  return (
    <div className="min-h-screen bg-background">
      {/* Header with timer */}
      <div className="sticky top-0 z-50 bg-background border-b">
        <div className="container max-w-3xl mx-auto px-4 py-3">
          <div className="flex items-center justify-between">
            <div className="text-sm text-muted-foreground">
              Question {currentQuestion + 1} of {questions.length}
            </div>
            <div className={`text-lg font-mono font-bold ${isTimeWarning ? 'text-red-500 animate-pulse' : ''}`}>
              {formatTime(timeLeft)}
            </div>
          </div>
          <Progress value={progress} className="mt-2" />
        </div>
      </div>

      {/* Standing reminder — the rule has to be visible while it applies */}
      <div className="bg-red-100 dark:bg-red-950/40 border-b border-red-300 dark:border-red-800">
        <div className="container max-w-3xl mx-auto px-4 py-2 text-center text-xs text-red-800 dark:text-red-200">
          {warningCount > 0 ? (
            <strong>
              Warning {warningCount} of 2 — leave this window again and your quiz is
              submitted as-is and you are blocked for {FIRST_OFFENSE_HOURS} hours.
            </strong>
          ) : (
            <>
              Do not leave this window. Leaving twice submits your quiz and blocks
              you for {FIRST_OFFENSE_HOURS} hours, then {REPEAT_OFFENSE_HOURS}.
            </>
          )}
        </div>
      </div>

      {/* Question */}
      <div className="container max-w-3xl mx-auto px-4 py-8">
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2 mb-2">
              <Badge variant="outline">
                {isMultipleChoice(question.question_type) ? 'Select all that apply' : 'Select one'}
              </Badge>
              <span className="text-sm text-muted-foreground">{question.points} points</span>
            </div>
            <CardTitle className="text-xl leading-relaxed">{question.question}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              {question.options.map((option, idx) => {
                const isSelected = (answers[question.id] || []).includes(idx);
                return (
                  <button
                    key={idx}
                    onClick={() => handleAnswerSelect(question.id, idx, isMultipleChoice(question.question_type))}
                    className={`w-full text-left p-4 rounded-lg border-2 transition-all ${
                      isSelected
                        ? 'border-primary bg-primary/10'
                        : 'border-muted hover:border-primary/50'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <div className={`w-6 h-6 ${isMultipleChoice(question.question_type) ? 'rounded' : 'rounded-full'} border-2 flex items-center justify-center ${
                        isSelected ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground'
                      }`}>
                        {isSelected && (isMultipleChoice(question.question_type) ? '✓' : '●')}
                      </div>
                      <span>{option}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </CardContent>
        </Card>

        {/* Navigation */}
        <div className="flex items-center justify-between mt-6">
          <Button
            variant="outline"
            onClick={() => setCurrentQuestion(prev => prev - 1)}
            disabled={currentQuestion === 0}
          >
            Previous
          </Button>

          <div className="text-sm text-muted-foreground">
            {answeredCount} of {questions.length} answered
          </div>

          {currentQuestion === questions.length - 1 ? (
            <Button
              onClick={() => handleSubmit(false)}
              disabled={submitting}
            >
              {submitting ? 'Submitting...' : 'Submit Quiz'}
            </Button>
          ) : (
            <Button
              onClick={() => setCurrentQuestion(prev => prev + 1)}
            >
              Next
            </Button>
          )}
        </div>

        {/* Question navigator */}
        <div className="mt-8 p-4 bg-muted rounded-lg">
          <div className="text-sm text-muted-foreground mb-3">Jump to question:</div>
          <div className="flex flex-wrap gap-2">
            {questions.map((q, idx) => {
              const isAnswered = !!answers[q.id];
              const isCurrent = idx === currentQuestion;
              return (
                <button
                  key={q.id}
                  onClick={() => setCurrentQuestion(idx)}
                  className={`w-8 h-8 rounded text-sm font-medium ${
                    isCurrent
                      ? 'bg-primary text-primary-foreground'
                      : isAnswered
                        ? 'bg-green-500 text-white'
                        : 'bg-background border'
                  }`}
                >
                  {idx + 1}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Warning Dialog */}
      <AlertDialog open={warningDialogOpen} onOpenChange={setWarningDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="text-red-600">
              Warning {warningCount} of 2 — you left the test window
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3">
                <p>
                  You must stay in this window until you submit. Switching tabs,
                  opening another window, or clicking outside the test all count as
                  leaving.
                </p>
                <p className="font-bold text-red-600">
                  If you leave again, your quiz is submitted exactly as it stands and
                  you will be blocked from retaking it for {FIRST_OFFENSE_HOURS} hours.
                  Every block after that lasts {REPEAT_OFFENSE_HOURS} hours.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogAction>I understand — back to the quiz</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
