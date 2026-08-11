import { Router } from 'express';
import { createInvitation, listInvitations } from '../controllers/invitationController';
import { authMiddleware } from '../middlewares/auth';

const router = Router();

router.use(authMiddleware);

router.post('/', createInvitation);
router.get('/', listInvitations);

export default router;
