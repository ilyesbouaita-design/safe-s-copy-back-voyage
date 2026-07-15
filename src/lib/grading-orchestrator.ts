// =============================================================================
// grading-orchestrator.ts
// Orchestrates grading for an entire exam attempt using the German Evaluation
// Engine. Loads data from Supabase, delegates per-question grading to the new
// engine, persists results back, and returns a summary.
// =============================================================================

import { supabase } from "./supabase";
import {
  correctAnswer as gradeWithEngine,
  createFullyLoadedEngine,
  translateFeedback,
} from "./eval-engine/adapters/lovable/index.ts";
import type {
  BacExamQuestion as EngineQuestion,
  LovableCorrectionResult,
} from "./eval-engine/adapters/lovable/index.ts";

const { engine } = createFullyLoadedEngine();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Grading result for one question. Same shape the previous grading-engine.ts
 * (V1) GradeResult used -- score, maxScore, isCorrect, isPartial, feedback_fr,
 * feedback_de -- plus one additive field: needsManualReview, surfacing the
 * new engine's own manual-review signal (a low-confidence semantic judgment,
 * or content the engine can't grade automatically) that V1 had no concept of
 * at all. Existing code destructuring only the original fields is unaffected.
 */
export interface GradeResult {
  score: number;
  maxScore: number;
  isCorrect: boolean;
  isPartial: boolean;
  feedback_fr: string;
  feedback_de: string;
  needsManualReview?: boolean;
}

export interface ExamGradingResult {
  attemptId: string;
  totalScore: number;
  maxScore: number;
  percentage: number;
  questionResults: Record<string, GradeResult>;
  gradedAt: string;
}

// ---------------------------------------------------------------------------
// Internal Supabase row shapes -- confirmed directly against this project's
// own Supabase-generated src/lib/database.types.ts (ground truth: the real
// exam_questions/exam_attempts/exam_answers columns), not assumed. The
// PREVIOUS version of this file used bac_type/bac_content/user_id/
// student_response, none of which exist in the real schema (which has type/
// content/student_id/response instead) -- meaning grading through this file
// was already non-functional before this change, on top of the exam page
// never actually calling gradeExamAttempt() at all (see exam.$examId.tsx's
// handleSubmit, fixed alongside this file to actually invoke this function).
// ---------------------------------------------------------------------------

interface ExamAttemptRow {
  id: string;
  exam_id: string;
  student_id: string;
  status: string;
  score: number | null;
  max_score: number | null;
}

interface QuestionRow {
  id: string;
  section_id: string;
  type: string;
  content: any;
  points: number;
  order_index: number;
  prompt_fr?: string | null;
  prompt_de?: string | null;
  grade_method?: string | null;
}

interface AnswerRow {
  id: string;
  attempt_id: string;
  question_id: string;
  response: any;
  score: number | null;
  is_correct: boolean | null;
  feedback_fr: string | null;
  feedback_ar: string | null;
  graded_at: string | null;
  graded_method: string | null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Map the new engine's adapter output into this file's GradeResult shape,
 * rescaled to the question's real points.
 *
 * Every profile in the engine declares a fixed point total (by design --
 * "no percentages, no implicit weights... set in the profile"), which need
 * not equal a specific real question's own points column (confirmed via a
 * local simulation while integrating: a grammatik_satzbau/Finalsatz question
 * given points=1 came back with maxScore=0.5, that profile's own fixed
 * total). Rescaling here, universally, is safe because "replace V1 entirely"
 * means every bac_type now goes through this one path -- there is no other
 * engine's behavior to stay compatible with for any subset of types, unlike
 * the earlier, narrower integration (bac-voyage's own PR) that scoped this
 * same fix to exactly 3 types for that reason.
 */
function toGradeResult(result: LovableCorrectionResult, questionPoints: number): GradeResult {
  const needsRescale = result.maxScore > 0 && result.maxScore !== questionPoints;
  const factor = needsRescale ? questionPoints / result.maxScore : 1;
  const score = round2(result.score * factor);
  const maxScore = needsRescale ? round2(questionPoints) : result.maxScore;
  return {
    score,
    maxScore,
    isCorrect: maxScore > 0 && score >= maxScore,
    isPartial: score > 0 && score < maxScore,
    feedback_fr: translateFeedback(result.feedback, "fr"),
    feedback_de: translateFeedback(result.feedback, "de"),
    needsManualReview: result.manual,
  };
}

// ---------------------------------------------------------------------------
// Main orchestrator
// ---------------------------------------------------------------------------

/**
 * Grade an entire exam attempt with the German Evaluation Engine, covering
 * all 18 real bac_types -- replacing grading-engine.ts's (V1's) dispatch
 * entirely, per this project's decision to go all-in rather than keep a
 * fallback engine for any subset of types.
 *
 * 1. Loads the attempt and the student's locale preference (profiles.locale
 *    -- the real schema has no per-exam locale field).
 * 2. Loads questions and answers.
 * 3. Grades every answer via the engine's correctAnswer().
 * 4. Persists per-answer results and the overall attempt score.
 * 5. Returns a complete ExamGradingResult.
 *
 * If grading throws for a single question (a genuinely unexpected error --
 * the engine's own correctAnswer() already converts ordinary content gaps,
 * like a question type it doesn't recognize, into a manual-review result
 * rather than throwing), the error is caught, the question is marked
 * graded_method = "error_manual", and grading continues for the rest.
 */
export async function gradeExamAttempt(attemptId: string): Promise<ExamGradingResult> {
  // -- 1. Load the attempt --------------------------------------------------
  const { data: attempt, error: attemptErr } = await supabase
    .from("exam_attempts")
    .select("*")
    .eq("id", attemptId)
    .single();

  if (attemptErr || !attempt) {
    throw new Error(`Failed to load exam attempt ${attemptId}: ${attemptErr?.message ?? "not found"}`);
  }
  const typedAttempt = attempt as ExamAttemptRow;

  // -- 2. Load the student's locale preference -------------------------------
  const { data: profile } = await supabase
    .from("profiles")
    .select("locale")
    .eq("id", typedAttempt.student_id)
    .single();
  const locale: "fr" | "ar" = profile?.locale === "ar" ? "ar" : "fr";
  void locale; // reserved for when this repo's translation layer becomes locale-aware beyond fr/de

  // -- 3. Load sections (ordered) --------------------------------------------
  const { data: sections, error: sectionsErr } = await supabase
    .from("exam_sections")
    .select("id, order_index")
    .eq("exam_id", typedAttempt.exam_id)
    .order("order_index", { ascending: true });

  if (sectionsErr) throw new Error(`Failed to load sections: ${sectionsErr.message}`);
  const sectionIds = (sections ?? []).map((s: { id: string }) => s.id);

  if (sectionIds.length === 0) {
    return { attemptId, totalScore: 0, maxScore: 0, percentage: 0, questionResults: {}, gradedAt: new Date().toISOString() };
  }

  // -- 4. Load questions for all sections -------------------------------------
  const { data: questions, error: questionsErr } = await supabase
    .from("exam_questions")
    .select("*")
    .in("section_id", sectionIds)
    .order("order_index", { ascending: true });

  if (questionsErr) throw new Error(`Failed to load questions: ${questionsErr.message}`);
  const typedQuestions = (questions ?? []) as QuestionRow[];

  // -- 5. Load all answers for this attempt -----------------------------------
  const { data: answers, error: answersErr } = await supabase
    .from("exam_answers")
    .select("*")
    .eq("attempt_id", attemptId);

  if (answersErr) throw new Error(`Failed to load answers: ${answersErr.message}`);
  const typedAnswers = (answers ?? []) as AnswerRow[];

  const answerByQuestion = new Map<string, AnswerRow>();
  for (const a of typedAnswers) answerByQuestion.set(a.question_id, a);

  // -- 6. Grade each answer with the German Evaluation Engine ------------------
  const questionResults: Record<string, GradeResult> = {};
  let totalScore = 0;
  let maxScore = 0;

  for (const question of typedQuestions) {
    const answer = answerByQuestion.get(question.id);
    maxScore += question.points;

    if (!answer) {
      questionResults[question.id] = {
        score: 0,
        maxScore: question.points,
        isCorrect: false,
        isPartial: false,
        feedback_fr: "Aucune réponse fournie.",
        feedback_de: "Keine Antwort gegeben.",
        needsManualReview: false,
      };
      continue;
    }

    let result: GradeResult;
    let gradedMethod = "auto";

    try {
      const adaptedQuestion: EngineQuestion = {
        id: question.id,
        type: question.type,
        bac_content: question.content,
        prompt_fr: question.prompt_fr ?? "",
        prompt_de: question.prompt_de ?? "",
        points: question.points,
        grade_method: (question.grade_method as EngineQuestion["grade_method"]) ?? "auto",
        order_index: question.order_index,
      };
      const engineResult = gradeWithEngine(engine, adaptedQuestion, answer.response);
      result = toGradeResult(engineResult, question.points);
      gradedMethod = result.needsManualReview ? "manual" : "auto";
    } catch (err) {
      console.error(`[grading-orchestrator] Error grading question ${question.id}:`, err);
      result = {
        score: 0,
        maxScore: question.points,
        isCorrect: false,
        isPartial: false,
        feedback_fr: "Erreur lors de la correction automatique. Cette question sera corrigée manuellement.",
        feedback_de: "Fehler bei der automatischen Korrektur. Diese Frage wird manuell korrigiert.",
        needsManualReview: true,
      };
      gradedMethod = "error_manual";
    }

    questionResults[question.id] = result;
    totalScore += result.score;

    // -- 7. Persist per-answer result -----------------------------------------
    const now = new Date().toISOString();
    const { error: updateAnswerErr } = await supabase
      .from("exam_answers")
      .update({
        score: result.score,
        is_correct: result.isCorrect,
        feedback_fr: result.feedback_fr,
        feedback_ar: result.feedback_de, // feedback_ar column stores the German feedback -- pre-existing convention, preserved as-is
        graded_at: now,
        graded_method: gradedMethod,
      })
      .eq("id", answer.id);

    if (updateAnswerErr) {
      console.error(`[grading-orchestrator] Failed to update answer ${answer.id}:`, updateAnswerErr.message);
    }
  }

  // -- 8. Persist attempt-level results ----------------------------------------
  const gradedAt = new Date().toISOString();
  const percentage = maxScore > 0 ? Math.round((totalScore / maxScore) * 10000) / 100 : 0;

  const { error: updateAttemptErr } = await supabase
    .from("exam_attempts")
    .update({
      score: totalScore,
      max_score: maxScore,
      status: "graded",
      graded_at: gradedAt,
    })
    .eq("id", attemptId);

  if (updateAttemptErr) {
    console.error(`[grading-orchestrator] Failed to update attempt ${attemptId}:`, updateAttemptErr.message);
  }

  // -- 9. Return full results ---------------------------------------------------
  return { attemptId, totalScore, maxScore, percentage, questionResults, gradedAt };
}
