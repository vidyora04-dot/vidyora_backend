// v3 demo data (fresh DB only, called from seed()): assignments with submissions (one graded with feedback),
// public teacher profiles for the seeded teachers (generic bios — no invented institutions or awards), and the
// "Breathing" chapter test closed so its default after_close answer visibility shows the reveal in the demo.
import { db, transaction } from './connection.js';

const userId = (email) => db.prepare('SELECT id FROM users WHERE email = ?').get(email)?.id ?? null;
const batchByName = (name) => db.prepare('SELECT id, course_id FROM batches WHERE name = ?').get(name);
const subjectId = (courseId, name) => db.prepare('SELECT id FROM subjects WHERE course_id = ? AND name = ?').get(courseId, name)?.id ?? null;
const iso = (dayOffset, hourUtc = 12) => {
  const d = new Date(Date.now() + dayOffset * 86_400_000);
  d.setUTCHours(hourUtc, 30, 0, 0);
  return d.toISOString();
};

const PROFILES = [
  ['teacher@vidyora.local', 'Biology & Physics mentor for NEET', 'Teaches NEET and Class 11–12 science in small live batches. Focuses on NCERT-first concept building, regular practice tests and one-to-one doubt clearing.', 'Ph.D. (Life Sciences)', 12, ['Biology', 'Physics', 'Chemistry'], 1],
  ['sneha.iyer@vidyora.local', 'Mathematics faculty for JEE', 'Helps JEE aspirants build speed and accuracy through structured problem-solving, weekly tests and clear step-by-step explanations.', 'M.Sc. (Mathematics)', 8, ['Mathematics', 'Physics'], 2],
  ['farhan.khan@vidyora.local', 'Board exam coach, Classes 9–10', 'Prepares Class 9–10 students for board exams with chapter-wise practice, answer-writing tips and revision plans.', 'M.Sc., B.Ed.', 7, ['Mathematics', 'Science'], 3],
  ['kavita.nair@vidyora.local', 'Nursing educator', 'Supports B.Sc. Nursing, GNM and ANM students with anatomy, physiology and fundamentals of nursing, linking theory to the clinical syllabus.', 'M.Sc. (Nursing)', 10, ['Anatomy & Physiology', 'Fundamentals of Nursing'], 4],
];

export function seedV3() {
  const teacher = userId('teacher@vidyora.local');
  const student = userId('student@vidyora.local');
  const aditya = userId('aditya.singh@example.in');
  const kabir = userId('kabir.malhotra@example.in');
  const neet = batchByName('NEET 2027 – Batch A');
  const pcb = batchByName('Class 11 PCB – Evening');

  transaction(() => {
    const insProfile = db.prepare(`INSERT OR IGNORE INTO teacher_profiles (user_id, headline, bio, qualification, experience_years, subjects, is_public, sort_order)
                                   VALUES (?, ?, ?, ?, ?, ?, 1, ?)`);
    for (const [email, headline, bio, qual, years, subjects, order] of PROFILES) {
      const id = userId(email);
      if (id) insProfile.run(id, headline, bio, qual, years, JSON.stringify(subjects), order);
    }

    db.prepare("UPDATE tests SET status = 'closed' WHERE title = 'Breathing & Exchange of Gases – Chapter Test'").run();

    if (!teacher || !neet || !pcb) return;
    const insA = db.prepare(`INSERT INTO assignments (course_id, batch_id, subject_id, title, instructions, max_marks, due_at, allow_late, status, created_by, created_at, updated_at)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insS = db.prepare(`INSERT INTO assignment_submissions (assignment_id, student_id, text_answer, submitted_at, is_late, status, marks, feedback, graded_by, graded_at)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const add = (...a) => Number(insA.run(...a).lastInsertRowid);

    const laws = add(neet.course_id, neet.id, subjectId(neet.course_id, 'Physics'), 'Laws of Motion – Numericals Worksheet',
      'Solve all 10 numericals from the DPP. Show the free-body diagram, the equation used and units in every step. Upload a clear photo or PDF of your work, or type your answers.',
      20, iso(3, 18), 1, 'published', teacher, iso(-2, 6), iso(-2, 6));
    insS.run(laws, aditya, 'Q1: a = F/m = 12/4 = 3 m/s². Q2: T = 24 N ... (all 10 answers typed with working).', iso(-1, 14), 0,
      'graded', 17, 'Well-structured working and correct units. Revisit Q7: the pseudo force acts opposite to the frame\'s acceleration.', teacher, iso(0, 4));
    insS.run(laws, student, 'Q1: 3 m/s². Q2: 24 N. Q3: 5 s. (Free-body diagrams attached in my notebook — will upload a photo.)', iso(0, 3), 0,
      'submitted', null, null, null, null);

    const mole = add(pcb.course_id, pcb.id, subjectId(pcb.course_id, 'Chemistry'), 'Mole Concept – Practice Problems',
      'Answer the 8 practice problems on moles, molar mass and limiting reagent. Write the formula before substituting values.',
      10, iso(-1, 18), 1, 'published', teacher, iso(-5, 6), iso(-5, 6));
    insS.run(mole, student, '1) 0.5 mol  2) 44 g/mol  3) 3.011 × 10²³ molecules  4) O2 is the limiting reagent ...', iso(-2, 13), 0,
      'graded', 8, 'Good work. In Q4, compare mole ratios rather than masses to find the limiting reagent.', teacher, iso(-1, 5));
    insS.run(mole, kabir, '1) 0.5 mol  2) 44 g/mol  3) 6.022 × 10²³  4) H2 ...', iso(0, 2), 1, 'submitted', null, null, null, null);

    add(neet.course_id, neet.id, subjectId(neet.course_id, 'Botany'), 'Cell: The Unit of Life – Labelled Diagrams',
      'Draw and label a plant cell and an animal cell. List three differences between them.', 10, iso(7, 18), 0, 'draft', teacher, iso(0, 5), iso(0, 5));
  });
}
