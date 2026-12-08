import * as service from './doubts.service.js';
import { ok } from '../../utils/response.js';
import { getPagination } from '../../utils/pagination.js';
import { audit } from '../../utils/audit.js';
import { discardUpload, sendStored } from '../../utils/fileUpload.js';

export function list(req, res) {
  const { rows, meta } = service.list(req.user, req.valid.query, getPagination(req.query));
  return ok(res, rows, meta);
}

export function answer(req, res) {
  let d;
  try {
    d = service.answer(req.user, req.valid.params.id, req.body.answer, req.upload);
  } catch (err) {
    discardUpload(req);
    throw err;
  }
  audit(req, 'doubt.answer', 'doubt', d.id, { course_id: d.course_id });
  return ok(res, d);
}

export function attachment(req, res, next) {
  sendStored(res, next, service.attachmentFor(req.user, req.valid.params.id, 'question'));
}

export function answerAttachment(req, res, next) {
  sendStored(res, next, service.attachmentFor(req.user, req.valid.params.id, 'answer'));
}
