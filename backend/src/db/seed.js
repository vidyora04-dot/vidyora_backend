// Development seed data. Safe to run repeatedly: does nothing if any user exists.
// v5 §28.2: in production (NODE_ENV=production) only the course catalogue is seeded unless SEED_DEMO=1;
// roles, permissions and site settings come from migrate(). Create the first super admin with `npm run create-admin`.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { db, transaction } from './connection.js';
import { migrate } from './migrate.js';
import { jitsiRoomUrl } from '../utils/jitsi.js';
import { scoreAnswers } from '../modules/tests/tests.service.js';
import { SEED_TESTS, SEED_ATTEMPTS } from './seed-tests.js';
import { seedV4 } from './seed-v4.js';
import { seedV3 } from './seed-v3.js';
import { seedCurriculum } from './seed-curriculum.js';
import { config } from '../config/env.js';
import { DEMO_PASSWORD } from '../utils/bootstrap.js';

// ---------- time helpers (classes are scheduled in IST, stored as UTC ISO) ----------
const IST_OFFSET_MIN = 330;
function istAt(dayOffset, hh, mm = 0) {
  const nowIst = new Date(Date.now() + IST_OFFSET_MIN * 60_000);
  const utcMs = Date.UTC(nowIst.getUTCFullYear(), nowIst.getUTCMonth(), nowIst.getUTCDate() + dayOffset, hh, mm) - IST_OFFSET_MIN * 60_000;
  return new Date(utcMs).toISOString();
}
const dateOffset = (days) => istAt(days, 12).slice(0, 10);
// Past timestamps only (clamped to "now" so nothing created today appears in the future).
const daysAgoIso = (days, hh = 11) => {
  const t = istAt(-days, hh);
  return Date.parse(t) > Date.now() ? new Date(Date.now() - 60_000).toISOString() : t;
};

// ---------- static content ----------
const CATEGORIES = [
  ['school', 'School Education', 'Live small-group classes for Class 6 to 12 — CBSE, ICSE and State Boards.', 1],
  ['competitive', 'Competitive Exams', 'Focused NEET and JEE preparation with concept clarity, practice and test series.', 2],
  ['nursing', 'Nursing Education', 'Semester-wise tutoring and exam support for B.Sc. Nursing, GNM and ANM students.', 3],
];

// [category, slug, title, level, fee, short, description, subjects]
const COURSES = [
  ['school', 'class-6-8-foundation', 'Class 6–8 Foundation', 'Class 6–8', 18000,
    'Build strong basics in Maths and Science with live classes of just 6 students.',
    'A concept-first foundation programme for Classes 6, 7 and 8 (CBSE/ICSE/State Boards). Weekly live classes, worksheets, monthly tests and parent updates help students fall in love with Maths and Science early.',
    ['Mathematics', 'Science', 'English', 'Social Science', 'Mental Ability']],
  ['school', 'class-9-10-board-prep', 'Class 9–10 Board Prep', 'Class 9–10', 24000,
    'Complete board-exam preparation with chapter tests and sample papers.',
    'Structured coverage of the full Class 9 and 10 syllabus with NCERT-aligned notes, chapter-wise tests, previous-year board papers and doubt sessions. Small batches mean every student gets individual attention.',
    ['Mathematics', 'Physics', 'Chemistry', 'Biology', 'English', 'Social Science']],
  ['school', 'class-11-12-medical-pcb', 'Class 11–12 Medical (PCB)', 'Class 11–12', 36000,
    'Physics, Chemistry and Biology for board exams with a NEET-ready approach.',
    'Board-focused teaching of Physics, Chemistry and Biology that also builds the depth needed for NEET. Includes NCERT line-by-line Biology, numericals practice and regular unit tests.',
    ['Physics', 'Chemistry', 'Biology', 'English']],
  ['school', 'class-11-12-non-medical-pcm', 'Class 11–12 Non-Medical (PCM)', 'Class 11–12', 36000,
    'Physics, Chemistry and Mathematics for boards with JEE fundamentals.',
    'Rigorous PCM preparation for Class 11 and 12 boards with problem-solving sessions that bridge the gap to JEE Main. Weekly assignments and monthly full-syllabus tests.',
    ['Physics', 'Chemistry', 'Mathematics', 'English', 'Computer Science']],
  ['school', 'class-11-12-commerce', 'Class 11–12 Commerce', 'Class 11–12', 30000,
    'Accountancy, Business Studies and Economics made simple and practical.',
    'Commerce stream coaching with real-world examples, ledger practice, case studies and board-pattern tests. Applied Mathematics support included.',
    ['Accountancy', 'Business Studies', 'Economics', 'Applied Mathematics', 'English']],
  ['school', 'class-11-12-arts-humanities', 'Class 11–12 Arts / Humanities', 'Class 11–12', 28000,
    'History, Political Science, Geography and more with answer-writing practice.',
    'Humanities coaching that focuses on understanding, map work and high-scoring answer writing. Ideal for students also preparing for CUET.',
    ['History', 'Political Science', 'Geography', 'Economics', 'Psychology', 'English']],
  ['competitive', 'neet-complete', 'NEET Complete', 'Class 11–12 & Droppers', 65000,
    'Full NEET-UG preparation: Physics, Chemistry, Botany and Zoology.',
    'A complete NEET-UG programme with live concept classes, NCERT-based Biology mastery, daily practice problems, weekly mock tests in NTA pattern and one-to-one doubt clearing — all in batches of only 6 students.',
    ['Physics', 'Physical Chemistry', 'Organic Chemistry', 'Inorganic Chemistry', 'Botany', 'Zoology']],
  ['competitive', 'jee-main-advanced', 'JEE Main & Advanced', 'Class 11–12 & Droppers', 70000,
    'Problem-solving focused coaching for JEE Main and JEE Advanced.',
    'Deep conceptual coverage of Physics, Chemistry and Mathematics with advanced problem sets, PYQ analysis, chapter tests and full-length JEE Main / Advanced mocks with detailed analytics.',
    ['Physics', 'Chemistry', 'Mathematics']],
  ['nursing', 'bsc-nursing', 'B.Sc. Nursing', 'Undergraduate (4 years)', 45000,
    'Semester-wise tutoring and university exam support for B.Sc. Nursing.',
    'Live tutoring aligned with the INC syllabus for B.Sc. Nursing — clear explanations of Anatomy, Physiology and nursing subjects, viva preparation and university-pattern question practice.',
    ['Anatomy & Physiology', 'Nutrition & Biochemistry', 'Nursing Foundations', 'Psychology', 'Microbiology', 'Community Health Nursing']],
  ['nursing', 'gnm', 'GNM (General Nursing & Midwifery)', 'Diploma (3 years)', 32000,
    'Exam-focused support for GNM students across all three years.',
    'Small-group live classes for GNM students covering theory, nursing procedures and state-board exam patterns with regular revision tests.',
    ['Anatomy & Physiology', 'Fundamentals of Nursing', 'Community Health Nursing', 'Medical-Surgical Nursing', 'Mental Health Nursing', 'Midwifery']],
  ['nursing', 'anm', 'ANM (Auxiliary Nurse Midwifery)', 'Diploma (2 years)', 25000,
    'Practical, easy-to-follow coaching for ANM students.',
    'Supportive coaching for ANM students covering community health, child health and midwifery with bilingual explanations and exam practice.',
    ['Community Health Nursing', 'Health Promotion', 'Primary Health Care Nursing', 'Child Health Nursing', 'Midwifery']],
];

// [name, email, role, phone, status, profile?]
const USERS = [
  ['Rajesh Malhotra', 'superadmin@vidyora.local', 'super_admin', '+91 98100 11001'],
  ['Priya Sharma', 'admin@vidyora.local', 'admin', '+91 98100 11002'],
  ['Dr. Anil Verma', 'teacher@vidyora.local', 'teacher', '+91 98100 22001'],
  ['Sneha Iyer', 'sneha.iyer@vidyora.local', 'teacher', '+91 98100 22002'],
  ['Mohammed Farhan', 'farhan.khan@vidyora.local', 'teacher', '+91 98100 22003'],
  ['Kavita Nair', 'kavita.nair@vidyora.local', 'teacher', '+91 98100 22004'],
  ['Rohan Gupta', 'student@vidyora.local', 'student', '+91 98765 43210', 'active', ['Class 11', 'Jaipur', 'Sanjay Gupta', '+91 98290 12345']],
  ['Ananya Reddy', 'ananya.reddy@example.in', 'student', '+91 90000 10001', 'active', ['Class 12', 'Hyderabad', 'Srinivas Reddy', '+91 90000 20001']],
  ['Aditya Singh', 'aditya.singh@example.in', 'student', '+91 90000 10002', 'active', ['Dropper', 'Lucknow', 'Ravindra Singh', '+91 90000 20002']],
  ['Ishita Banerjee', 'ishita.banerjee@example.in', 'student', '+91 90000 10003', 'active', ['Class 11', 'Kolkata', 'Debashis Banerjee', '+91 90000 20003']],
  ['Kabir Malhotra', 'kabir.malhotra@example.in', 'student', '+91 90000 10004', 'active', ['Class 11', 'Delhi', 'Neha Malhotra', '+91 90000 20004']],
  ['Meera Pillai', 'meera.pillai@example.in', 'student', '+91 90000 10005', 'active', ['Class 12', 'Kochi', 'Suresh Pillai', '+91 90000 20005']],
  ['Arjun Patel', 'arjun.patel@example.in', 'student', '+91 90000 10006', 'active', ['Class 12', 'Ahmedabad', 'Hitesh Patel', '+91 90000 20006']],
  ['Saanvi Joshi', 'saanvi.joshi@example.in', 'student', '+91 90000 10007', 'active', ['Class 11', 'Pune', 'Amit Joshi', '+91 90000 20007']],
  ['Vihaan Chopra', 'vihaan.chopra@example.in', 'student', '+91 90000 10008', 'active', ['Class 12', 'Chandigarh', 'Rakesh Chopra', '+91 90000 20008']],
  ['Diya Kapoor', 'diya.kapoor@example.in', 'student', '+91 90000 10009', 'active', ['Dropper', 'Kota', 'Manish Kapoor', '+91 90000 20009']],
  ['Aryan Mishra', 'aryan.mishra@example.in', 'student', '+91 90000 10010', 'active', ['Class 12', 'Patna', 'Alok Mishra', '+91 90000 20010']],
  ['Tanvi Deshmukh', 'tanvi.deshmukh@example.in', 'student', '+91 90000 10011', 'active', ['Class 10', 'Nagpur', 'Prakash Deshmukh', '+91 90000 20011']],
  ['Nikhil Rao', 'nikhil.rao@example.in', 'student', '+91 90000 10012', 'active', ['Class 10', 'Bengaluru', 'Venkatesh Rao', '+91 90000 20012']],
  ['Pooja Yadav', 'pooja.yadav@example.in', 'student', '+91 90000 10013', 'active', ['Class 9', 'Indore', 'Rajendra Yadav', '+91 90000 20013']],
  ['Simran Kaur', 'simran.kaur@example.in', 'student', '+91 90000 10014', 'active', ['B.Sc. Nursing Year 1', 'Amritsar', 'Gurpreet Kaur', '+91 90000 20014']],
  ['Lakshmi Menon', 'lakshmi.menon@example.in', 'student', '+91 90000 10015', 'active', ['B.Sc. Nursing Year 1', 'Thiruvananthapuram', 'Ramesh Menon', '+91 90000 20015']],
  ['Vikram Joshi', 'vikram.joshi@example.in', 'student', '+91 90000 10016', 'suspended', ['Class 12', 'Bhopal', 'Mahesh Joshi', '+91 90000 20016']],
];

// [key, course slug, name, teacher email|null, max, start offset days, schedule note, status, student emails]
const BATCHES = [
  ['neet', 'neet-complete', 'NEET 2027 – Batch A', 'teacher@vidyora.local', 6, -30, 'Mon, Wed, Fri · 5:00–6:30 PM IST', 'active',
    ['student@vidyora.local', 'aditya.singh@example.in', 'ishita.banerjee@example.in', 'diya.kapoor@example.in']],
  ['pcb', 'class-11-12-medical-pcb', 'Class 11 PCB – Evening', 'teacher@vidyora.local', 6, -21, 'Tue, Thu, Sat · 7:00–8:00 PM IST', 'active',
    ['student@vidyora.local', 'kabir.malhotra@example.in', 'saanvi.joshi@example.in']],
  ['jee', 'jee-main-advanced', 'JEE 2027 – Alpha', 'sneha.iyer@vidyora.local', 6, -45, 'Mon to Fri · 4:00–5:30 PM IST', 'active',
    ['ananya.reddy@example.in', 'meera.pillai@example.in', 'arjun.patel@example.in', 'vihaan.chopra@example.in', 'aryan.mishra@example.in', 'diya.kapoor@example.in']],
  ['board10', 'class-9-10-board-prep', 'Class 10 Boards – Morning', 'farhan.khan@vidyora.local', 6, -14, 'Sat & Sun · 9:00–10:30 AM IST', 'active',
    ['tanvi.deshmukh@example.in', 'nikhil.rao@example.in', 'pooja.yadav@example.in']],
  ['bsc', 'bsc-nursing', 'B.Sc. Nursing Year 1 – Batch 1', 'kavita.nair@vidyora.local', 6, -10, 'Tue & Thu · 6:00–7:00 PM IST', 'active',
    ['simran.kaur@example.in', 'lakshmi.menon@example.in']],
  ['found8', 'class-6-8-foundation', 'Class 8 Foundation – Weekend', null, 6, 10, 'Sat & Sun · 11:00 AM–12:00 PM IST', 'planned', []],
];

// [batch key, subject, title, day offset, hh, mm, duration, is_free]
const CLASSES = [
  ['neet', 'Zoology', 'Human Physiology: Breathing & Exchange of Gases', -5, 17, 0, 90, false],
  ['neet', 'Physics', 'Laws of Motion – Problem Practice', -3, 17, 0, 90, false],
  ['neet', 'Botany', 'Cell: The Unit of Life', 0, 21, 0, 90, false],
  ['neet', 'Physical Chemistry', 'Mole Concept & Stoichiometry', 2, 17, 0, 90, false],
  ['neet', 'Zoology', 'Structural Organisation in Animals', 4, 17, 0, 90, false],
  ['neet', 'Physics', 'Work, Energy & Power', 6, 17, 0, 90, false],
  ['pcb', 'Chemistry', 'Some Basic Concepts of Chemistry', -4, 19, 0, 60, false],
  ['pcb', 'Biology', 'The Living World – Taxonomy', -2, 19, 0, 60, false],
  ['pcb', 'Physics', 'Units & Measurements', 1, 19, 0, 60, false],
  ['pcb', 'Biology', 'Biological Classification', 3, 19, 0, 60, false],
  ['pcb', 'Chemistry', 'Structure of Atom', 5, 19, 0, 60, false],
  ['jee', 'Mathematics', 'Quadratic Equations – Advanced Problems', -2, 16, 0, 90, false],
  ['jee', 'Physics', 'Rotational Motion', 1, 16, 0, 90, false],
  ['jee', 'Chemistry', 'Chemical Bonding', 2, 16, 0, 90, false],
  ['jee', 'Mathematics', 'Free Demo: Limits Made Easy', 3, 18, 30, 60, true],
  ['board10', 'Mathematics', 'Real Numbers & Polynomials', -1, 9, 0, 90, false],
  ['board10', 'Physics', 'Light – Reflection and Refraction', 2, 9, 0, 90, false],
  ['board10', 'Chemistry', 'Chemical Reactions & Equations', 3, 9, 0, 90, false],
  ['bsc', 'Anatomy & Physiology', 'The Cardiovascular System', -3, 18, 0, 60, false],
  ['bsc', 'Nursing Foundations', 'Vital Signs – Assessment & Recording', 1, 18, 0, 60, false],
  ['bsc', 'Microbiology', 'Infection Control & Sterilisation', 3, 18, 0, 60, true],
];

// [course slug, subject|null, title, type, description, by email, days ago]
const MATERIALS = [
  ['neet-complete', 'Zoology', 'Breathing & Exchange of Gases – Class Notes', 'pdf', 'Handwritten notes with NCERT line references.', 'teacher@vidyora.local', 5],
  ['neet-complete', 'Physics', 'Laws of Motion – DPP 01', 'worksheet', '25 daily practice problems with answer key.', 'teacher@vidyora.local', 3],
  ['neet-complete', 'Botany', 'Cell Biology – Lecture Slides', 'ppt', 'Slides used in the live class.', 'teacher@vidyora.local', 2],
  ['neet-complete', null, 'NEET Mock Test 01 – Assignment', 'assignment', '180 questions, NTA pattern. Submit within 3 days.', 'teacher@vidyora.local', 1],
  ['neet-complete', 'Zoology', 'Recording: Breathing & Exchange of Gases', 'recording', 'Full class recording.', 'teacher@vidyora.local', 5],
  ['class-11-12-medical-pcb', 'Chemistry', 'Mole Concept – Formula Sheet', 'pdf', 'One-page summary of all formulas.', 'teacher@vidyora.local', 4],
  ['class-11-12-medical-pcb', 'Biology', 'The Living World – Worksheet', 'worksheet', 'Taxonomy practice questions.', 'teacher@vidyora.local', 2],
  ['class-11-12-medical-pcb', null, 'NCERT Exemplar – Official Link', 'link', 'Reference link for exemplar problems.', 'teacher@vidyora.local', 6],
  ['jee-main-advanced', 'Mathematics', 'Quadratic Equations – Problem Set', 'worksheet', 'JEE Advanced level problems.', 'sneha.iyer@vidyora.local', 2],
  ['jee-main-advanced', 'Physics', 'Rotational Motion – Notes', 'pdf', 'Concept notes with solved examples.', 'sneha.iyer@vidyora.local', 1],
  ['class-9-10-board-prep', 'Mathematics', 'Real Numbers – Chapter Test', 'assignment', 'Board-pattern chapter test, 40 marks.', 'farhan.khan@vidyora.local', 1],
  ['class-9-10-board-prep', 'Physics', 'Light – Ray Diagrams', 'ppt', 'All important ray diagrams.', 'farhan.khan@vidyora.local', 3],
  ['bsc-nursing', 'Anatomy & Physiology', 'Cardiovascular System – Notes', 'pdf', 'Illustrated notes for Unit 5.', 'kavita.nair@vidyora.local', 3],
  ['bsc-nursing', 'Nursing Foundations', 'Vital Signs Recording Sheet', 'worksheet', 'Practice chart for TPR & BP.', 'kavita.nair@vidyora.local', 2],
];

// [student email, course slug, subject|null, question, answer|null, answered by email|null, days ago]
const DOUBTS = [
  ['student@vidyora.local', 'neet-complete', 'Zoology', 'Why does the oxygen dissociation curve shift to the right when CO2 concentration increases?',
    'Higher pCO2 lowers blood pH (Bohr effect). The lower pH reduces haemoglobin\'s affinity for O2, so it releases oxygen more easily in the tissues — that is the rightward shift.', 'teacher@vidyora.local', 4],
  ['student@vidyora.local', 'neet-complete', 'Physics', 'In pseudo-force problems, when do we add the pseudo force — only in non-inertial frames?', null, null, 1],
  ['student@vidyora.local', 'class-11-12-medical-pcb', 'Chemistry', 'How do I find the limiting reagent quickly when the masses are given?', null, null, 0],
  ['aditya.singh@example.in', 'neet-complete', 'Botany', 'What is the difference between plasmodesmata and gap junctions?', null, null, 2],
  ['kabir.malhotra@example.in', 'class-11-12-medical-pcb', 'Biology', 'Is binomial nomenclature always written in italics, even in handwritten answers?',
    'In handwritten answers, underline the genus and species names separately — that is the accepted equivalent of italics.', 'teacher@vidyora.local', 3],
  ['ananya.reddy@example.in', 'jee-main-advanced', 'Mathematics', 'For which values of k does kx² + 2x + 1 = 0 have real and distinct roots?', null, null, 1],
  ['simran.kaur@example.in', 'bsc-nursing', 'Anatomy & Physiology', 'What is the normal cardiac output in an adult and how is it calculated?', null, null, 1],
];

// [name, phone, email, course_interest, message, type, status, notes, days ago]
const ENQUIRIES = [
  ['Sunita Agarwal', '+91 98111 22334', 'sunita.agarwal@example.in', 'NEET Complete', 'My daughter is in Class 11. Please share batch timings and fee details.', 'demo', 'new', null, 0],
  ['Ramesh Tiwari', '+91 98222 33445', null, 'Class 9–10 Board Prep', 'Looking for Maths and Science tuition for my son in Class 9.', 'contact', 'new', null, 1],
  ['Farah Siddiqui', '+91 98333 44556', 'farah.s@example.in', 'B.Sc. Nursing', 'Do you cover second year subjects too?', 'contact', 'contacted', 'Called on Monday, sending brochure.', 3],
  ['Harish Kumar', '+91 98444 55667', 'harish.k@example.in', 'JEE Main & Advanced', 'Want to book a free demo class for JEE.', 'demo', 'converted', 'Enrolled in JEE 2027 – Alpha waitlist.', 8],
  ['Neelam Saxena', '+91 98555 66778', null, 'Class 6–8 Foundation', 'Is there a weekend batch for Class 7?', 'demo', 'new', null, 0],
  ['Deepak Chauhan', '+91 98666 77889', 'deepak.c@example.in', 'GNM', 'Need help for GNM 2nd year exams.', 'contact', 'closed', 'Not interested after fee discussion.', 12],
  ['Aisha Khan', '+91 98777 88990', 'aisha.khan@example.in', 'Class 11–12 Commerce', 'Accountancy coaching for Class 12 boards?', 'contact', 'new', null, 2],
  ['Manoj Pandey', '+91 98888 99001', null, 'Class 11–12 Medical (PCB)', 'Please call after 6 PM.', 'demo', 'contacted', 'Demo scheduled for this week.', 4],
];

/** Categories, courses and their subjects (INSERT OR IGNORE; subjects only for newly inserted courses). */
function seedCatalog() {
  const insCat = db.prepare('INSERT OR IGNORE INTO categories (slug, name, description, sort_order) VALUES (?, ?, ?, ?)');
  for (const c of CATEGORIES) insCat.run(...c);
  const catId = Object.fromEntries(db.prepare('SELECT slug, id FROM categories').all().map((r) => [r.slug, r.id]));
  const insCourse = db.prepare(`INSERT OR IGNORE INTO courses (category_id, slug, title, short_description, description, level, fee, is_active)
                                VALUES (?, ?, ?, ?, ?, ?, ?, 1)`);
  const insSubj = db.prepare('INSERT INTO subjects (course_id, name) VALUES (?, ?)');
  for (const [cat, slug, title, level, fee, short, desc, subjects] of COURSES) {
    const res = insCourse.run(catId[cat], slug, title, short, desc, level, fee);
    if (res.changes) for (const s of subjects) insSubj.run(Number(res.lastInsertRowid), s);
  }
}

/** Production without SEED_DEMO=1: catalogue only (once — an edited/emptied catalogue is never re-filled). */
function seedProductionBase() {
  migrate();
  const hasCatalog = db.prepare('SELECT COUNT(*) AS n FROM categories').get().n > 0;
  if (!hasCatalog) transaction(seedCatalog);
  console.log(`Production seed: ${hasCatalog ? 'catalogue already present' : 'course catalogue created'}; no demo users or data (set SEED_DEMO=1 to add them).`);
  if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) {
    console.log('Create the first super admin:  npm run create-admin -- --email you@example.com --name "Your Name"');
  }
  return false;
}

export function seed({ force = false } = {}) {
  if (!config.seedDemo) return seedProductionBase();
  migrate();
  const existing = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (existing > 0 && !force) {
    console.log(`Seed skipped: database already has ${existing} user(s). Use "npm run db:reset" for a fresh database.`);
    return false;
  }

  const hash = bcrypt.hashSync(DEMO_PASSWORD, 10);

  transaction(() => {
    const roleId = Object.fromEntries(db.prepare('SELECT key, id FROM roles').all().map((r) => [r.key, r.id]));

    seedCatalog(); // categories, courses + subjects
    const course = Object.fromEntries(db.prepare('SELECT slug, id FROM courses').all().map((r) => [r.slug, r.id]));
    const subjectId = (slug, name) => (name ? db.prepare('SELECT id FROM subjects WHERE course_id = ? AND name = ?').get(course[slug], name)?.id ?? null : null);

    // users
    const insUser = db.prepare('INSERT INTO users (name, email, phone, password_hash, role_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const insProfile = db.prepare('INSERT INTO student_profiles (user_id, class_level, city, guardian_name, guardian_phone) VALUES (?, ?, ?, ?, ?)');
    USERS.forEach(([name, email, role, phone, status = 'active', profile], i) => {
      const created = daysAgoIso(60 - i);
      const res = insUser.run(name, email, phone, hash, roleId[role], status, created, created);
      if (profile) insProfile.run(Number(res.lastInsertRowid), ...profile);
    });
    const user = Object.fromEntries(db.prepare('SELECT email, id FROM users').all().map((r) => [r.email, r.id]));

    // batches + enrolments
    const insBatch = db.prepare(`INSERT INTO batches (course_id, name, teacher_id, max_students, start_date, schedule_note, status, created_at)
                                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const insEnr = db.prepare('INSERT INTO enrollments (batch_id, student_id, enrolled_at) VALUES (?, ?, ?)');
    const batch = {};
    for (const [key, slug, name, teacher, max, startOff, note, status, students] of BATCHES) {
      const res = insBatch.run(course[slug], name, teacher ? user[teacher] : null, max, dateOffset(startOff), note, status, daysAgoIso(Math.max(1, -startOff + 5)));
      batch[key] = { id: Number(res.lastInsertRowid), slug, teacher };
      students.forEach((s, i) => insEnr.run(batch[key].id, user[s], daysAgoIso(Math.max(0, -startOff - i))));
    }

    // live classes
    const insClass = db.prepare(`INSERT INTO live_classes (batch_id, subject_id, title, starts_at, duration_min, meeting_url, recording_url, is_free, status, created_by)
                                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const now = Date.now();
    const recordingUrl = (title) => `https://www.youtube.com/results?search_query=${encodeURIComponent(`${title} NCERT lecture`)}`;
    // One class for the demo student that always starts within the next 24 h (next half hour, +2 h).
    const soon = new Date(Math.ceil((now + 2 * 3_600_000) / 1_800_000) * 1_800_000).toISOString();
    const classRows = CLASSES.map(([key, subj, title, day, hh, mm, dur, free]) => [key, subj, title, istAt(day, hh, mm), dur, free]);
    classRows.push(['neet', 'Botany', 'Plant Kingdom – Live Doubt-Clearing Session', soon, 60, false]);
    for (const [key, subj, title, starts, dur, free] of classRows) {
      const b = batch[key];
      const ended = Date.parse(starts) + dur * 60_000 < now;
      insClass.run(b.id, subjectId(b.slug, subj), title, starts, dur, jitsiRoomUrl(), ended ? recordingUrl(title) : null, free ? 1 : 0,
        ended ? 'completed' : 'scheduled', b.teacher ? user[b.teacher] : user['admin@vidyora.local']);
    }

    // attendance for completed classes (deterministic mix; the demo student misses one and is late once)
    const insAtt = db.prepare(`INSERT INTO class_attendance (class_id, student_id, status, joined_at, marked_by, updated_at)
                               VALUES (?, ?, ?, ?, ?, ?)`);
    const done = db.prepare(`SELECT lc.id, lc.batch_id, lc.starts_at, lc.duration_min, b.teacher_id FROM live_classes lc
                             JOIN batches b ON b.id = lc.batch_id WHERE lc.status = 'completed' ORDER BY lc.starts_at`).all();
    const enrolled = db.prepare("SELECT student_id FROM enrollments WHERE batch_id = ? AND status = 'active' ORDER BY id");
    let k = 0;
    for (const c of done) {
      for (const { student_id: sid } of enrolled.all(c.batch_id)) {
        k += 1;
        let status = k % 7 === 0 ? 'absent' : k % 5 === 0 ? 'late' : 'present';
        if (sid === user['student@vidyora.local']) status = ['present', 'late', 'present', 'absent'][k % 4];
        const startMs = Date.parse(c.starts_at);
        const joined = status === 'absent' ? null : new Date(startMs + (status === 'late' ? 14 : -3) * 60_000).toISOString();
        insAtt.run(c.id, sid, status, joined, c.teacher_id, new Date(startMs + c.duration_min * 60_000).toISOString());
      }
    }

    // materials
    const insMat = db.prepare(`INSERT INTO materials (course_id, subject_id, title, type, url, description, created_by, created_at)
                               VALUES (?, ?, ?, ?, '#', ?, ?, ?)`);
    for (const [slug, subj, title, type, desc, by, ago] of MATERIALS) {
      insMat.run(course[slug], subjectId(slug, subj), title, type, desc, user[by], daysAgoIso(ago, 10));
    }

    // doubts
    const insDoubt = db.prepare(`INSERT INTO doubts (student_id, course_id, subject_id, question, answer, status, answered_by, created_at, answered_at)
                                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [st, slug, subj, q, a, by, ago] of DOUBTS) {
      insDoubt.run(user[st], course[slug], subjectId(slug, subj), q, a, a ? 'answered' : 'open', by ? user[by] : null,
        daysAgoIso(ago, 9), a ? daysAgoIso(Math.max(0, ago - 1), 20) : null);
    }

    // enquiries
    const insEnq = db.prepare(`INSERT INTO enquiries (name, phone, email, course_interest, message, type, status, notes, created_at)
                               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    ENQUIRIES.forEach(([n, p, e, c, m, t, s, notes, ago], i) => insEnq.run(n, p, e, c, m, t, s, notes, daysAgoIso(ago, 8 + i)));
    const freeClass = db.prepare("SELECT id, title FROM live_classes WHERE is_free = 1 AND status = 'scheduled' ORDER BY starts_at LIMIT 1").get();
    if (freeClass) {
      db.prepare(`INSERT INTO enquiries (name, phone, email, course_interest, message, type, status, class_id, created_at)
                  VALUES (?, ?, ?, ?, ?, 'free_session', 'new', ?, ?)`)
        .run('Rahul Bhatt', '+91 98999 00112', 'rahul.bhatt@example.in', 'JEE Main & Advanced', `Booking for: ${freeClass.title}`, freeClass.id, daysAgoIso(0, 7));
    }

    // tests + questions
    const insTest = db.prepare(`INSERT INTO tests (course_id, batch_id, subject_id, title, type, instructions, duration_min, negative_marks,
                                  available_from, available_until, status, show_answers, created_by, created_at, updated_at)
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`);
    const insQ = db.prepare(`INSERT INTO test_questions (test_id, question, options, correct_index, marks, explanation, sort_order)
                             VALUES (?, ?, ?, ?, 4, ?, ?)`);
    const testIds = {};
    for (const [key, slug, bkey, subj, title, type, dur, neg, status, instr, by, questions] of SEED_TESTS) {
      const created = daysAgoIso(status === 'draft' ? 1 : 5, 10);
      const from = status === 'draft' ? null : daysAgoIso(4, 9);
      const until = key === 'neet-laws' ? istAt(7, 23, 0) : null;
      const res = insTest.run(course[slug], bkey ? batch[bkey].id : null, subjectId(slug, subj), title, type, instr, dur, neg,
        from, until, status, user[by], created, created);
      testIds[key] = Number(res.lastInsertRowid);
      questions.forEach(([q, opts, correct, expl], i) => insQ.run(testIds[key], q, JSON.stringify(opts), correct, expl, i + 1));
    }
    const insAttempt = db.prepare(`INSERT INTO test_attempts (test_id, student_id, status, started_at, submitted_at, answers, score, max_score, correct, wrong, unanswered)
                                   VALUES (?, ?, 'submitted', ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [key, email, picks, ago] of SEED_ATTEMPTS) {
      const t = db.prepare('SELECT id, negative_marks FROM tests WHERE id = ?').get(testIds[key]);
      const qs = db.prepare('SELECT id, correct_index, marks FROM test_questions WHERE test_id = ? ORDER BY sort_order').all(t.id);
      const answers = Object.fromEntries(qs.map((q, i) => [String(q.id), picks[i] ?? null]));
      const r = scoreAnswers(qs, answers, t.negative_marks);
      const started = daysAgoIso(ago, 18);
      const submitted = new Date(Date.parse(started) + 14 * 60_000).toISOString();
      insAttempt.run(t.id, user[email], started, submitted, JSON.stringify(answers), r.score, r.max_score, r.correct, r.wrong, r.unanswered);
    }

    // in-app notifications for the demo accounts
    const insN = db.prepare('INSERT INTO notifications (user_id, type, title, body, link, is_read, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const NOTES = [
      ['student@vidyora.local', 'class_scheduled', 'New class: Plant Kingdom – Live Doubt-Clearing Session', 'NEET 2027 – Batch A · starts within the next few hours', '/portal/student/timetable', 0, 0],
      ['student@vidyora.local', 'test_published', 'New test: Laws of Motion – Weekly Test', 'NEET Complete · 8 questions · 25 min', '/portal/student/tests', 0, 1],
      ['student@vidyora.local', 'material_added', 'New study material: NEET Mock Test 01 – Assignment', 'NEET Complete', '/portal/student/materials', 0, 1],
      ['student@vidyora.local', 'doubt_answered', 'Your doubt has been answered', 'Dr. Anil Verma answered: Why does the oxygen dissociation curve shift to the right…', '/portal/student/doubts', 1, 3],
      ['student@vidyora.local', 'enrollment_added', 'You have been enrolled in Class 11 PCB – Evening', 'Class 11–12 Medical (PCB) · Teacher: Dr. Anil Verma', '/portal/student/courses', 1, 20],
      ['teacher@vidyora.local', 'doubt_new', 'New doubt from Rohan Gupta', 'Class 11–12 Medical (PCB) · Chemistry: How do I find the limiting reagent quickly…', '/portal/teacher/doubts', 0, 0],
      ['teacher@vidyora.local', 'doubt_new', 'New doubt from Aditya Singh', 'NEET Complete · Botany: What is the difference between plasmodesmata and gap junctions?', '/portal/teacher/doubts', 0, 2],
      ['teacher@vidyora.local', 'announcement', 'Staff meeting on Saturday', 'Monthly academic review at 11:00 AM IST on the staff Jitsi room.', null, 1, 4],
      ['admin@vidyora.local', 'enquiry_new', 'Free session booking: Rahul Bhatt', 'JEE Main & Advanced · +91 98999 00112', '/portal/admin/enquiries', 0, 0],
      ['admin@vidyora.local', 'enquiry_new', 'Demo request: Sunita Agarwal', 'NEET Complete · +91 98111 22334', '/portal/admin/enquiries', 0, 0],
      ['admin@vidyora.local', 'announcement', 'Welcome to the new VIDYORA portal', 'Tests, attendance, reports and announcements are now live.', null, 1, 5],
      ['superadmin@vidyora.local', 'enquiry_new', 'Free session booking: Rahul Bhatt', 'JEE Main & Advanced · +91 98999 00112', '/portal/admin/enquiries', 0, 0],
      ['superadmin@vidyora.local', 'announcement', 'Site settings are editable', 'Add the contact phone, email and address under Settings so they appear on the website.', '/portal/admin/settings', 0, 1],
    ];
    for (const [email, type, title, body, link, read, ago] of NOTES) insN.run(user[email], type, title, body, link, read, daysAgoIso(ago, 9));
  });
  seedV3(); // v3 assignments, teacher profiles (src/db/seed-v3.js)
  seedV4(); // v4 recordings / live chat demo data (src/db/seed-v4.js)
  seedCurriculum(); // §39 sample NEET curriculum (src/db/seed-curriculum.js; demo seed only)

  console.log('Seed complete. Demo accounts (password "Vidyora@123"):');
  for (const e of ['superadmin@vidyora.local', 'admin@vidyora.local', 'teacher@vidyora.local', 'student@vidyora.local']) console.log(`  - ${e}`);
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  seed();
}
