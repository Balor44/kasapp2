import { Router } from 'express';
import { getOperatorBalance, setPause } from '../controllers/admin.controller';

const router = Router();
router.get('/operator-balance', getOperatorBalance);
router.post('/pause', setPause);
export default router;
