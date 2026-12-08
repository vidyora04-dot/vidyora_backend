import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './tests.controller.js';
import * as s from './tests.schemas.js';

const r = Router();
const params = validate(idParam, 'params');
const read = [authenticate, can('tests.read')];
const manage = [authenticate, can('tests.manage')];
const take = [authenticate, can('tests.take')];

// staff
r.get('/tests', ...read, validate(s.testsQuery, 'query'), c.list);
r.get('/tests/:id', ...read, params, c.get);
r.post('/tests', ...manage, validate(s.createTestSchema), c.create);
r.patch('/tests/:id', ...manage, params, validate(s.updateTestSchema), c.update);
r.delete('/tests/:id', ...manage, params, c.remove);
r.post('/tests/:id/questions', ...manage, params, validate(s.createQuestionSchema), c.addQuestion);
r.patch('/questions/:id', ...manage, params, validate(s.updateQuestionSchema), c.updateQuestion);
r.delete('/questions/:id', ...manage, params, c.deleteQuestion);
r.post('/tests/:id/publish', ...manage, params, c.publish);
r.post('/tests/:id/close', ...manage, params, c.close);
r.get('/tests/:id/results', ...read, params, c.results);

// student
r.get('/student/tests', ...take, c.studentList);
r.post('/student/tests/:id/start', ...take, params, c.start);
r.put('/student/tests/:id/answers', ...take, params, validate(s.saveAnswersSchema), c.saveAnswers);
r.post('/student/tests/:id/submit', ...take, params, validate(s.submitSchema), c.submit);
r.get('/student/tests/:id/result', ...take, params, c.result);

export default r;
