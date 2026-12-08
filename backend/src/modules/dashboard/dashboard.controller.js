import * as service from './dashboard.service.js';
import { ok } from '../../utils/response.js';

export const admin = (req, res) => ok(res, service.admin());
export const teacher = (req, res) => ok(res, service.teacher(req.user.id));
