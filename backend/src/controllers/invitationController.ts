import { Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import crypto from 'crypto';
import { z } from 'zod';
import { AuthRequest } from '../types';

const prisma = new PrismaClient();

const invitationSchema = z.object({});

function normalizeIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const raw = ip.split(',')[0].trim();
  return raw.replace(/^::ffff:/, '');
}

function getClientIp(req: Request): string | null {
  const forwarded = req.headers['x-forwarded-for'] as string | undefined;
  const ip = forwarded ? forwarded.split(',')[0].trim() : req.socket.remoteAddress;
  return normalizeIp(ip);
}

export async function createInvitation(req: AuthRequest, res: Response) {
  try {
    invitationSchema.parse(req.body);

    const clientIp = getClientIp(req);
    const token = crypto.randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const invitation = await prisma.invitation.create({
      data: {
        token,
        inviterId: req.userId!,
        createdByIp: clientIp || undefined,
        expiresAt,
      },
    });

    return res.status(201).json({ invitation });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors[0].message });
    }

    console.error('Erro ao criar convite:', error);
    return res.status(500).json({ error: 'Erro ao criar convite' });
  }
}

export async function listInvitations(req: AuthRequest, res: Response) {
  try {
    const invitations = await prisma.invitation.findMany({
      where: {
        inviterId: req.userId!,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    return res.json({ invitations });
  } catch (error) {
    console.error('Erro ao listar convites:', error);
    return res.status(500).json({ error: 'Erro ao listar convites' });
  }
}
