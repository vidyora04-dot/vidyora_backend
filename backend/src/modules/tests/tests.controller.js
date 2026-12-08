import * as service from './tests.service.js';
import { ok, created } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';

const pid = (req) => req.valid.params.id;

export function list(req, res) {
  const { rows, meta } = service.list(req.user, req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export const get = (req, res) => ok(res, service.get(req.user, pid(req)));

export function create(req, res) {
  const t = service.create(req.user, req.body);
  audit(req, 'test.create', 'test', t.id, { title: t.title, course_id: t.course_id });
  return created(res, t);
}

export function update(req, res) {
  const t = service.update(req.user, pid(req), req.body);
  audit(req, 'test.update', 'test', t.id, { changes: req.body });
  return ok(res, t);
}

export function remove(req, res) {
  const t = service.remove(req.user, pid(req));
  audit(req, 'test.delete', 'test', t.id, { title: t.title });
  return ok(res, { id: t.id, deleted: true });
}

export function publish(req, res) {
  const t = service.publish(req.user, pid(req));
  audit(req, 'test.publish', 'test', t.id, { title: t.title });
  return ok(res, t);
}

export function close(req, res) {
  const t = service.close(req.user, pid(req));
  audit(req, 'test.close', 'test', t.id, { title: t.title });
  return ok(res, t);
}

export function addQuestion(req, res) {
  const q = service.addQuestion(req.user, pid(req), req.body);
  audit(req, 'test.question.create', 'test', q.test_id, { question_id: q.id });
  return created(res, q);
}

export function updateQuestion(req, res) {
  const { question, test_id } = service.updateQuestion(req.user, pid(req), req.body);
  audit(req, 'test.question.update', 'test', test_id, { question_id: question.id });
  return ok(res, question);
}

export function deleteQuestion(req, res) {
  const q = service.deleteQuestion(req.user, pid(req));
  audit(req, 'test.question.delete', 'test', q.test_id, { question_id: q.id });
  return ok(res, { id: q.id, deleted: true });
}

export const results = (req, res) => ok(res, service.results(req.user, pid(req)));

// student
export const studentList = (req, res) => ok(res, service.studentList(req.user.id));

export function start(req, res) {
  const r = service.start(req.user.id, pid(req));
  audit(req, 'test.start', 'test', pid(req), { attempt_id: r.attempt_id });
  return ok(res, r);
}

export const saveAnswers = (req, res) => ok(res, service.saveAnswers(req.user.id, pid(req), req.body.answers));

export function submit(req, res) {
  const r = service.submit(req.user.id, pid(req), req.body.answers);
  audit(req, 'test.submit', 'test', pid(req), { attempt_id: r.attempt_id, score: r.score, max_score: r.max_score, late: r.late });
  return ok(res, r);
}

export const result = (req, res) => ok(res, service.result(req.user.id, pid(req)));
