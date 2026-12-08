import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './helpers.js';

let s;
let teacher; let student; let outsider; let otherTeacher; let admin;
let neetCourse; let zoology;
before(async () => {
  s = await startServer();
  [teacher, student, outsider, otherTeacher, admin] = await Promise.all(
    ['teacher@vidyora.local', 'student@vidyora.local', 'ananya.reddy@example.in', 'sneha.iyer@vidyora.local', 'admin@vidyora.local'].map((e) => s.as(e)),
  );
  neetCourse = s.q.courseId('neet-complete');
  zoology = s.q.subjectId('neet-complete', 'Zoology');
});
after(async () => { await s.close(); });

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

function form(fields, file) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  if (file) fd.append('file', new Blob([file.data], { type: file.type }), file.name);
  return fd;
}

const storedFiles = () => {
  const dir = path.join(s.dir, 'uploads', 'materials');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

let pdfMaterial;

test('upload a PDF: stored outside static roots, typed, students notified', async () => {
  const r = await teacher.post('/materials/upload', form(
    { course_id: neetCourse, subject_id: zoology, title: 'Neural Control – Notes', description: 'Chapter 21 notes' },
    { data: PDF, type: 'application/pdf', name: 'neural control notes.pdf' },
  ));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  pdfMaterial = r.data;
  assert.equal(r.data.type, 'pdf');
  assert.equal(r.data.has_file, true);
  assert.equal(r.data.file_name, 'neural control notes.pdf');
  assert.equal(r.data.file_size, PDF.length);
  assert.equal(r.data.mime_type, 'application/pdf');
  assert.equal(r.data.is_downloadable, true);
  assert.equal(r.data.file_url, `/api/v1/materials/${r.data.id}/file`);
  assert.ok(!('file_path' in r.data));

  const files = storedFiles();
  assert.equal(files.length, 1);
  assert.match(files[0], /^[0-9a-f-]{36}\.pdf$/);

  const notes = (await student.get('/notifications?unread=1')).data;
  assert.ok(notes.some((n) => n.type === 'material_added' && n.title.includes('Neural Control')));

  const listed = (await student.get('/student/materials')).data.find((m) => m.id === r.data.id);
  assert.equal(listed.has_file, true);
  assert.equal(listed.file_url, r.data.file_url);

  // type inference + explicit override
  const ppt = await teacher.post('/materials/upload', form(
    { course_id: neetCourse, title: 'Slides deck', is_downloadable: 'false' },
    { data: Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(40)]), type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', name: 'deck.pptx' },
  ));
  assert.equal(ppt.status, 201, JSON.stringify(ppt.body));
  assert.equal(ppt.data.type, 'ppt');
  assert.equal(ppt.data.is_downloadable, false);
  const img = await teacher.post('/materials/upload', form(
    { course_id: neetCourse, title: 'Diagram sheet', type: 'assignment' },
    { data: PNG, type: 'image/png', name: 'diagram.PNG' },
  ));
  assert.equal(img.status, 201);
  assert.equal(img.data.type, 'assignment');
  const txt = await teacher.post('/materials/upload', form({ course_id: neetCourse, title: 'Reading list' }, { data: Buffer.from('NCERT ch 1-4'), type: 'text/plain', name: 'list.txt' }));
  assert.equal(txt.data.type, 'worksheet');
});

test('rejected uploads: type, MIME mismatch, fake content, too large, missing file, bad fields, scope', async () => {
  const before = storedFiles().length;
  const cases = [
    [{ data: Buffer.from('MZ...'), type: 'application/x-msdownload', name: 'virus.exe' }, /not allowed/],
    [{ data: Buffer.from('<svg/>'), type: 'image/svg+xml', name: 'x.svg' }, /not allowed/],
    [{ data: Buffer.from('<html></html>'), type: 'text/html', name: 'page.html' }, /not allowed/],
    [{ data: PDF, type: 'text/plain', name: 'notes.pdf' }, /does not match/],
    [{ data: Buffer.from('just text pretending'), type: 'application/pdf', name: 'fake.pdf' }, /content does not match/],
    [{ data: Buffer.from('no extension'), type: 'application/pdf', name: 'noext' }, /not allowed/],
  ];
  for (const [file, re] of cases) {
    const r = await teacher.post('/materials/upload', form({ course_id: neetCourse, title: 'Should fail' }, file));
    assert.equal(r.status, 400, `${file.name}: ${JSON.stringify(r.body)}`);
    assert.equal(r.error.code, 'VALIDATION_ERROR');
    assert.match(r.error.message, re);
  }

  const big = Buffer.alloc(25 * 1024 * 1024 + 10, 0x20);
  PDF.copy(big);
  const tooBig = await teacher.post('/materials/upload', form({ course_id: neetCourse, title: 'Huge file' }, { data: big, type: 'application/pdf', name: 'huge.pdf' }));
  assert.equal(tooBig.status, 400);
  assert.equal(tooBig.error.code, 'VALIDATION_ERROR');
  assert.match(tooBig.error.message, /too large/);

  const noFile = await teacher.post('/materials/upload', form({ course_id: neetCourse, title: 'No file' }));
  assert.equal(noFile.status, 400);

  const badFields = await teacher.post('/materials/upload', form({ title: 'x' }, { data: PDF, type: 'application/pdf', name: 'a.pdf' }));
  assert.equal(badFields.status, 400);

  // teacher outside their courses
  const scope = await otherTeacher.post('/materials/upload', form({ course_id: neetCourse, title: 'Not my course' }, { data: PDF, type: 'application/pdf', name: 'a.pdf' }));
  assert.equal(scope.status, 403);

  // student cannot upload at all
  const st = await student.post('/materials/upload', form({ course_id: neetCourse, title: 'Student upload' }, { data: PDF, type: 'application/pdf', name: 'a.pdf' }));
  assert.equal(st.status, 403);

  assert.equal(storedFiles().length, before, 'no stray files left behind');
});

test('file download permissions', async () => {
  const url = `/materials/${pdfMaterial.id}/file`;

  const enrolled = await student.get(url, { raw: true });
  assert.equal(enrolled.status, 200);
  assert.equal(enrolled.headers.get('content-type'), 'application/pdf');
  assert.match(enrolled.headers.get('content-disposition'), /^inline; filename="neural control notes\.pdf"/);
  assert.equal(enrolled.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await enrolled.arrayBuffer()), PDF);

  const dl = await student.get(`${url}?download=1`, { raw: true });
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /^attachment;/);
  await dl.arrayBuffer();

  assert.equal((await outsider.get(url)).status, 403);
  assert.equal((await otherTeacher.get(url)).status, 403);
  assert.equal((await s.client().get(url)).status, 401);
  const staff = await teacher.get(url, { raw: true });
  assert.equal(staff.status, 200);
  await staff.arrayBuffer();
  const adm = await admin.get(`${url}?download=1`, { raw: true });
  assert.equal(adm.status, 200);
  await adm.arrayBuffer();

  // non-downloadable: students may view inline but not download; staff may download
  const locked = s.q.one("SELECT id FROM materials WHERE title = 'Slides deck'").id;
  assert.equal((await student.get(`/materials/${locked}/file?download=1`)).status, 403);
  const view = await student.get(`/materials/${locked}/file`, { raw: true });
  assert.equal(view.status, 200);
  assert.match(view.headers.get('content-disposition'), /^attachment;/, 'office files are never rendered inline');
  await view.arrayBuffer();
  const tdl = await teacher.get(`/materials/${locked}/file?download=1`, { raw: true });
  assert.equal(tdl.status, 200);
  await tdl.arrayBuffer();

  // link-only material has no file
  const linkOnly = s.q.one("SELECT id FROM materials WHERE file_path IS NULL AND course_id = ? LIMIT 1", neetCourse).id;
  assert.equal((await student.get(`/materials/${linkOnly}/file`)).status, 404);
});

test('uploads are not publicly exposed and path traversal is blocked', async () => {
  const name = storedFiles()[0];
  for (const p of [`/uploads/materials/${name}`, `/materials/${name}`, `/portal/../uploads/materials/${name}`, `/api/v1/../../uploads/materials/${name}`]) {
    const r = await fetch(s.origin + p);
    assert.notEqual(r.status, 200, p);
    const body = await r.text();
    assert.ok(!body.startsWith('%PDF'), p);
  }
  // a tampered DB path must never escape the uploads root
  const m = s.q.one("SELECT id FROM materials WHERE title = 'Reading list'").id;
  for (const evil of ['../../../../etc/passwd', '/etc/passwd', '..', 'materials/../../test.db']) {
    s.q.run('UPDATE materials SET file_path = ? WHERE id = ?', evil, m);
    const r = await teacher.get(`/materials/${m}/file`);
    assert.equal(r.status, 404, evil);
  }
});

test('deleting a material deletes its file', async () => {
  const before = storedFiles();
  const r = await teacher.del(`/materials/${pdfMaterial.id}`);
  assert.equal(r.status, 200);
  await new Promise((res) => setTimeout(res, 50));
  const after = storedFiles();
  assert.equal(after.length, before.length - 1);
  assert.ok(!after.some((f) => f.endsWith('.pdf')));
  assert.equal((await student.get(`/materials/${pdfMaterial.id}/file`)).status, 404);
});

test('JSON link materials still work and notify students', async () => {
  const r = await teacher.post('/materials', { course_id: neetCourse, title: 'NCERT online textbook', type: 'link', url: 'https://ncert.nic.in/textbook.php' });
  assert.equal(r.status, 201);
  assert.equal(r.data.has_file, false);
  assert.equal(r.data.file_url, null);
  assert.ok((await student.get('/notifications?unread=1')).data.some((n) => n.title.includes('NCERT online textbook')));
});
