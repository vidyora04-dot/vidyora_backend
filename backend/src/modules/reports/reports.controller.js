import * as service from './reports.service.js';
import * as progress from './progress.service.js';
import { insights as insightsFor } from './insights.service.js';
import { ok } from '../../utils/response.js';

export const overview = (req, res) => ok(res, service.overview(req.valid.query.days));
export const studentProgress = (req, res) => ok(res, progress.studentProgress(req.user.id));
export const batchProgress = (req, res) => ok(res, progress.batchProgress(req.user, req.valid.params.id));
export const insights = (req, res) => ok(res, insightsFor(req.user, req.valid.query)); // §36
