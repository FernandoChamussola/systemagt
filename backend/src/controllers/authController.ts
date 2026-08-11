import { Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { generateToken } from '../utils/jwt';
import { AuthRequest } from '../types';
import { enviarWhatsApp, formatarTelefone } from './notificationController';
import { enviarCodigoRecuperacao, enviarCodigoVerificacaoCadastro, isEmailConfigured } from '../services/emailService';

const prisma = new PrismaClient();

const registerSchema = z.object({
  nome: z.string().min(3, 'Nome deve ter no mínimo 3 caracteres'),
  email: z.string().email('Email inválido'),
  senha: z.string().min(6, 'Senha deve ter no mínimo 6 caracteres'),
  telefone: z.string().optional(),
  inviteToken: z.string().optional(),
});

const loginSchema = z.object({
  email: z.string().email('Email inválido'),
  senha: z.string().min(1, 'Senha é obrigatória'),
});

const requestResetSchema = z.object({
  telefone: z.string().min(9, 'Telefone invalido'),
});

const requestResetByEmailSchema = z.object({
  email: z.string().email('Email invalido'),
});

const verifyCodeSchema = z.object({
  telefone: z.string().min(9, 'Telefone invalido'),
  codigo: z.string().length(6, 'Codigo deve ter 6 digitos'),
});

const resetPasswordSchema = z.object({
  resetToken: z.string().min(1, 'Token e obrigatorio'),
  novaSenha: z.string().min(6, 'Senha deve ter no minimo 6 caracteres'),
});

const verifyRegistrationSchema = z.object({
  email: z.string().email('Email inválido'),
  codigo: z.string().length(6, 'Código deve ter 6 dígitos'),
});

const resendRegistrationSchema = z.object({
  email: z.string().email('Email inválido'),
});

function maskEmail(email: string): string {
  const [localPart, domain] = email.split('@');
  return localPart.slice(0, 2) + '***' + '@' + domain;
}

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

export async function register(req: Request, res: Response) {
  try {
    const { nome, email, senha, telefone, inviteToken } = registerSchema.parse(req.body);
    const clientIp = getClientIp(req);

    if (!isEmailConfigured()) {
      return res.status(503).json({
        error: 'Serviço de email não configurado. Não é possível concluir o cadastro.',
      });
    }

    const userExists = await prisma.user.findUnique({
      where: { email },
    });

    if (userExists) {
      return res.status(400).json({ error: 'Email já cadastrado' });
    }

    let invitation = null;
    if (inviteToken) {
      invitation = await prisma.invitation.findUnique({
        where: { token: inviteToken },
      });

      if (!invitation) {
        return res.status(400).json({ error: 'Convite inválido ou expirado.' });
      }

      if (invitation.usedAt) {
        return res.status(400).json({ error: 'Convite já utilizado.' });
      }

      if (invitation.expiresAt < new Date()) {
        return res.status(400).json({ error: 'Convite expirado.' });
      }

      if (invitation.createdByIp && clientIp && normalizeIp(invitation.createdByIp) === clientIp) {
        return res.status(400).json({ error: 'Não é possível usar o próprio convite a partir do mesmo IP.' });
      }
    }

    const recentPending = await prisma.pendingRegistration.findFirst({
      where: {
        email,
        criadoEm: {
          gte: new Date(Date.now() - 2 * 60 * 1000),
        },
      },
      orderBy: { criadoEm: 'desc' },
    });

    if (recentPending) {
      const waitSeconds = Math.ceil(
        (120000 - (Date.now() - recentPending.criadoEm.getTime())) / 1000
      );
      return res.status(429).json({
        error: `Aguarde ${waitSeconds} segundos antes de solicitar novo código`,
      });
    }

    const senhaHash = await bcrypt.hash(senha, 10);
    const telefoneFormatado = telefone ? formatarTelefone(telefone) : null;
    const codigo = crypto.randomInt(100000, 999999).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await prisma.pendingRegistration.deleteMany({
      where: { email },
    });

    await prisma.pendingRegistration.create({
      data: {
        nome,
        email,
        senha: senhaHash,
        telefone: telefoneFormatado,
        codigo,
        expiraEm: expiresAt,
        invitationId: invitation?.id,
      },
    });

    const resultado = await enviarCodigoVerificacaoCadastro(email, nome, codigo);

    if (!resultado.sucesso) {
      await prisma.pendingRegistration.deleteMany({
        where: { email },
      });
      console.error('Erro ao enviar email de verificação:', resultado.erro);
      return res.status(500).json({
        error: 'Erro ao enviar código por email. Tente novamente.',
      });
    }

    return res.status(200).json({
      message: 'Código de verificação enviado com sucesso',
      codeSentTo: maskEmail(email),
      requiresVerification: true,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors[0].message });
    }
    console.error('Erro no registro:', error);
    return res.status(500).json({ error: 'Erro ao processar cadastro' });
  }
}

export async function verifyRegistration(req: Request, res: Response) {
  try {
    const { email, codigo } = verifyRegistrationSchema.parse(req.body);

    const pending = await prisma.pendingRegistration.findFirst({
      where: {
        email,
        codigo,
        usado: false,
        expiraEm: {
          gte: new Date(),
        },
      },
      orderBy: { criadoEm: 'desc' },
      include: {
        invitation: true,
      },
    });

    if (!pending) {
      const latestPending = await prisma.pendingRegistration.findFirst({
        where: {
          email,
          usado: false,
          expiraEm: {
            gte: new Date(),
          },
        },
        orderBy: { criadoEm: 'desc' },
      });

      if (latestPending) {
        if (latestPending.tentativas >= 5) {
          await prisma.pendingRegistration.update({
            where: { id: latestPending.id },
            data: { usado: true },
          });

          return res.status(429).json({
            error: 'Muitas tentativas. Solicite um novo código.',
          });
        }

        await prisma.pendingRegistration.update({
          where: { id: latestPending.id },
          data: { tentativas: latestPending.tentativas + 1 },
        });
      }

      return res.status(400).json({
        error: 'Código inválido ou expirado',
      });
    }

    if (pending.tentativas >= 5) {
      await prisma.pendingRegistration.update({
        where: { id: pending.id },
        data: { usado: true },
      });

      return res.status(429).json({
        error: 'Muitas tentativas. Solicite um novo código.',
      });
    }

    const userExists = await prisma.user.findUnique({
      where: { email },
    });

    if (userExists) {
      await prisma.pendingRegistration.update({
        where: { id: pending.id },
        data: { usado: true },
      });
      return res.status(400).json({ error: 'Email já cadastrado' });
    }

    const user = await prisma.user.create({
      data: {
        nome: pending.nome,
        email: pending.email,
        senha: pending.senha,
        telefone: pending.telefone,
        invitedById: pending.invitation?.inviterId || undefined,
      },
      select: {
        id: true,
        nome: true,
        email: true,
        telefone: true,
        role: true,
        criadoEm: true,
        trialEndsAt: true,
      },
    });

    await prisma.pendingRegistration.update({
      where: { id: pending.id },
      data: { usado: true },
    });

    if (pending.invitation) {
      await prisma.invitation.update({
        where: { id: pending.invitation.id },
        data: {
          usedById: user.id,
          usedByIp: getClientIp(req) || undefined,
          usedAt: new Date(),
        },
      });
    }

    const token = await generateToken(user.id);

    return res.status(201).json({ user, token });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors[0].message });
    }
    console.error('Erro ao verificar cadastro:', error);
    return res.status(500).json({ error: 'Erro ao verificar código' });
  }
}

export async function resendRegistrationCode(req: Request, res: Response) {
  try {
    const { email } = resendRegistrationSchema.parse(req.body);

    if (!isEmailConfigured()) {
      return res.status(503).json({
        error: 'Serviço de email não configurado.',
      });
    }

    const userExists = await prisma.user.findUnique({
      where: { email },
    });

    if (userExists) {
      return res.status(400).json({ error: 'Email já cadastrado' });
    }

    const pending = await prisma.pendingRegistration.findFirst({
      where: {
        email,
        usado: false,
        expiraEm: {
          gte: new Date(),
        },
      },
      orderBy: { criadoEm: 'desc' },
    });

    if (!pending) {
      return res.status(400).json({
        error: 'Cadastro não encontrado ou expirado. Preencha o formulário novamente.',
      });
    }

    const recentPending = await prisma.pendingRegistration.findFirst({
      where: {
        email,
        criadoEm: {
          gte: new Date(Date.now() - 2 * 60 * 1000),
        },
      },
      orderBy: { criadoEm: 'desc' },
    });

    if (recentPending) {
      const waitSeconds = Math.ceil(
        (120000 - (Date.now() - recentPending.criadoEm.getTime())) / 1000
      );
      return res.status(429).json({
        error: `Aguarde ${waitSeconds} segundos antes de solicitar novo código`,
      });
    }

    const codigo = crypto.randomInt(100000, 999999).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await prisma.pendingRegistration.update({
      where: { id: pending.id },
      data: {
        codigo,
        expiraEm: expiresAt,
        tentativas: 0,
        criadoEm: new Date(),
      },
    });

    const resultado = await enviarCodigoVerificacaoCadastro(email, pending.nome, codigo);

    if (!resultado.sucesso) {
      console.error('Erro ao reenviar email de verificação:', resultado.erro);
      return res.status(500).json({
        error: 'Erro ao reenviar código por email. Tente novamente.',
      });
    }

    return res.json({
      message: 'Código reenviado com sucesso',
      codeSentTo: maskEmail(email),
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors[0].message });
    }
    console.error('Erro ao reenviar código de cadastro:', error);
    return res.status(500).json({ error: 'Erro ao reenviar código' });
  }
}

export async function login(req: Request, res: Response) {
  const ipAddress = req.headers['x-forwarded-for'] as string || req.socket.remoteAddress || null;
  const userAgent = req.headers['user-agent'] || null;

  try {
    const { email, senha } = loginSchema.parse(req.body);

    const user = await prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      // Registrar tentativa de login falha
      await prisma.accessLog.create({
        data: {
          userId: 'unknown',
          userEmail: email,
          userName: 'Desconhecido',
          ipAddress,
          userAgent,
          action: 'LOGIN_FAILED',
          success: false,
          errorMessage: 'Email não encontrado',
        },
      });
      return res.status(401).json({ error: 'Email ou senha incorretos' });
    }

    // Verificar se a conta está ativa
    if (!user.isActive) {
      await prisma.accessLog.create({
        data: {
          userId: user.id,
          userEmail: user.email,
          userName: user.nome,
          ipAddress,
          userAgent,
          action: 'LOGIN_BLOCKED',
          success: false,
          errorMessage: 'Conta desativada',
        },
      });
      return res.status(403).json({ error: 'Conta desativada. Contacte o administrador.' });
    }

    const senhaValida = await bcrypt.compare(senha, user.senha);

    if (!senhaValida) {
      await prisma.accessLog.create({
        data: {
          userId: user.id,
          userEmail: user.email,
          userName: user.nome,
          ipAddress,
          userAgent,
          action: 'LOGIN_FAILED',
          success: false,
          errorMessage: 'Senha incorreta',
        },
      });
      return res.status(401).json({ error: 'Email ou senha incorretos' });
    }

    // Registrar login bem-sucedido
    await prisma.accessLog.create({
      data: {
        userId: user.id,
        userEmail: user.email,
        userName: user.nome,
        ipAddress,
        userAgent,
        action: 'LOGIN',
        success: true,
      },
    });

    const token = await generateToken(user.id);

    return res.json({
      user: {
        id: user.id,
        nome: user.nome,
        email: user.email,
        telefone: user.telefone,
        role: user.role,
      },
      token,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors[0].message });
    }
    console.error('Erro no login:', error);
    return res.status(500).json({ error: 'Erro ao fazer login' });
  }
}

export async function me(req: AuthRequest, res: Response) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.userId },
      select: {
        id: true,
        nome: true,
        email: true,
        telefone: true,
        criadoEm: true,
        trialEndsAt: true,
      },
    });

    if (!user) {
      return res.status(404).json({ error: 'Usuário não encontrado' });
    }

    return res.json({ user });
  } catch (error) {
    console.error('Erro ao buscar usuário:', error);
    return res.status(500).json({ error: 'Erro ao buscar usuário' });
  }
}

export async function logout(req: Request, res: Response) {
  return res.json({ message: 'Logout realizado com sucesso' });
}

export async function requestPasswordReset(req: Request, res: Response) {
  try {
    const { telefone } = requestResetSchema.parse(req.body);

    // Format phone (adds 258 prefix if needed)
    const telefoneFormatado = formatarTelefone(telefone);

    // Find user by phone
    const user = await prisma.user.findFirst({
      where: {
        telefone: telefoneFormatado
      },
    });

    if (!user) {
      return res.status(404).json({
        error: 'Nenhuma conta encontrada com este numero de telefone'
      });
    }

    if (!user.telefone) {
      return res.status(400).json({
        error: 'Esta conta nao possui telefone cadastrado'
      });
    }

    // Rate limiting: Check if user requested code recently (last 2 minutes)
    const recentToken = await prisma.passwordResetToken.findFirst({
      where: {
        userId: user.id,
        criadoEm: {
          gte: new Date(Date.now() - 2 * 60 * 1000), // Last 2 minutes
        },
      },
      orderBy: { criadoEm: 'desc' },
    });

    if (recentToken) {
      const waitSeconds = Math.ceil((120000 - (Date.now() - recentToken.criadoEm.getTime())) / 1000);
      return res.status(429).json({
        error: `Aguarde ${waitSeconds} segundos antes de solicitar novo codigo`
      });
    }

    // Invalidate all previous tokens for this user
    await prisma.passwordResetToken.updateMany({
      where: {
        userId: user.id,
        usado: false,
      },
      data: {
        usado: true,
      },
    });

    // Generate 6-digit code
    const codigo = crypto.randomInt(100000, 999999).toString();

    // Create token with 10-minute expiration
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        telefone: telefoneFormatado,
        codigo,
        expiraEm: expiresAt,
      },
    });

    // Send WhatsApp message
    const mensagem =
      `Ola ${user.nome},\n\n` +
      `Seu codigo de recuperacao de senha e:\n\n` +
      `*${codigo}*\n\n` +
      `Este codigo expira em 10 minutos.\n\n` +
      `Se voce nao solicitou esta recuperacao, ignore esta mensagem.\n\n` +
      `#DEBTTRACKER`;

    // Use system phone as origin (can be configured)
   // const origemTelefone = process.env.SYSTEM_PHONE || '258840000000';
    const resultado = await enviarWhatsApp(telefoneFormatado, telefoneFormatado, mensagem);

    if (!resultado.sucesso) {
      console.error('Erro ao enviar WhatsApp:', resultado.erro);
      return res.status(500).json({
        error: 'Erro ao enviar codigo via WhatsApp. Tente novamente.'
      });
    }

    // Mask phone for security (show only last 4 digits)
    const maskedPhone = telefoneFormatado.slice(0, -4) + '****';

    res.json({
      message: 'Codigo enviado com sucesso',
      codeSentTo: maskedPhone
    });

  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors[0].message });
    }
    console.error('Erro ao solicitar recuperacao de senha:', error);
    res.status(500).json({ error: 'Erro ao processar solicitacao' });
  }
}

export async function verifyResetCode(req: Request, res: Response) {
  try {
    const { telefone, codigo } = verifyCodeSchema.parse(req.body);

    const telefoneFormatado = formatarTelefone(telefone);

    // Find valid token
    const token = await prisma.passwordResetToken.findFirst({
      where: {
        telefone: telefoneFormatado,
        codigo,
        usado: false,
        expiraEm: {
          gte: new Date(), // Not expired
        },
      },
      orderBy: { criadoEm: 'desc' },
    });

    if (!token) {
      return res.status(400).json({
        error: 'Codigo invalido ou expirado'
      });
    }

    // Check attempts (max 5 attempts)
    if (token.tentativas >= 5) {
      // Invalidate token after too many attempts
      await prisma.passwordResetToken.update({
        where: { id: token.id },
        data: { usado: true },
      });

      return res.status(429).json({
        error: 'Muitas tentativas. Solicite um novo codigo.'
      });
    }

    // Increment attempts
    await prisma.passwordResetToken.update({
      where: { id: token.id },
      data: { tentativas: token.tentativas + 1 },
    });

    // Generate temporary reset token (JWT-like, valid for 15 minutes)
    const resetToken = jwt.sign(
      {
        tokenId: token.id,
        userId: token.userId,
        type: 'password-reset'
      },
      process.env.JWT_SECRET || 'fallback-secret-change-me',
      { expiresIn: '15m' }
    );

    res.json({
      message: 'Codigo verificado com sucesso',
      resetToken
    });

  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors[0].message });
    }
    console.error('Erro ao verificar codigo:', error);
    res.status(500).json({ error: 'Erro ao verificar codigo' });
  }
}

export async function resetPassword(req: Request, res: Response) {
  try {
    const { resetToken, novaSenha } = resetPasswordSchema.parse(req.body);

    // Verify reset token
    let decoded: any;
    try {
      decoded = jwt.verify(
        resetToken,
        process.env.JWT_SECRET || 'fallback-secret-change-me'
      );
    } catch (error) {
      return res.status(400).json({ error: 'Token invalido ou expirado' });
    }

    if (decoded.type !== 'password-reset') {
      return res.status(400).json({ error: 'Token invalido' });
    }

    // Verify token still exists and not used
    const passwordToken = await prisma.passwordResetToken.findUnique({
      where: {
        id: decoded.tokenId,
      },
    });

    if (!passwordToken || passwordToken.usado) {
      return res.status(400).json({ error: 'Token invalido ou ja utilizado' });
    }

    if (passwordToken.expiraEm < new Date()) {
      return res.status(400).json({ error: 'Token expirado' });
    }

    // Hash new password
    const senhaHash = await bcrypt.hash(novaSenha, 10);

    // Update user password
    await prisma.user.update({
      where: { id: decoded.userId },
      data: { senha: senhaHash },
    });

    // Mark token as used
    await prisma.passwordResetToken.update({
      where: { id: passwordToken.id },
      data: { usado: true },
    });

    res.json({ message: 'Senha alterada com sucesso' });

  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors[0].message });
    }
    console.error('Erro ao resetar senha:', error);
    res.status(500).json({ error: 'Erro ao resetar senha' });
  }
}

export async function requestPasswordResetByEmail(req: Request, res: Response) {
  try {
    const { email } = requestResetByEmailSchema.parse(req.body);

    // Verificar se o serviço de email está configurado
    if (!isEmailConfigured()) {
      return res.status(503).json({
        error: 'Serviço de email não configurado. Use recuperação por WhatsApp.',
      });
    }

    // Buscar usuário pelo email
    const user = await prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      return res.status(404).json({
        error: 'Nenhuma conta encontrada com este email',
      });
    }

    // Rate limiting: Verificar se usuário solicitou código recentemente (últimos 2 minutos)
    const recentToken = await prisma.passwordResetToken.findFirst({
      where: {
        userId: user.id,
        criadoEm: {
          gte: new Date(Date.now() - 2 * 60 * 1000),
        },
      },
      orderBy: { criadoEm: 'desc' },
    });

    if (recentToken) {
      const waitSeconds = Math.ceil(
        (120000 - (Date.now() - recentToken.criadoEm.getTime())) / 1000
      );
      return res.status(429).json({
        error: `Aguarde ${waitSeconds} segundos antes de solicitar novo código`,
      });
    }

    // Invalidar todos os tokens anteriores do usuário
    await prisma.passwordResetToken.updateMany({
      where: {
        userId: user.id,
        usado: false,
      },
      data: {
        usado: true,
      },
    });

    // Gerar código de 6 dígitos
    const codigo = crypto.randomInt(100000, 999999).toString();

    // Criar token com expiração de 10 minutos
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        telefone: user.telefone || email, // Usar email como identificador se não tiver telefone
        codigo,
        expiraEm: expiresAt,
      },
    });

    // Enviar email com código
    const resultado = await enviarCodigoRecuperacao(email, user.nome, codigo);

    if (!resultado.sucesso) {
      console.error('Erro ao enviar email:', resultado.erro);
      return res.status(500).json({
        error: 'Erro ao enviar código por email. Tente novamente.',
      });
    }

    // Mascarar email para segurança
    const [localPart, domain] = email.split('@');
    const maskedEmail =
      localPart.slice(0, 2) + '***' + '@' + domain;

    res.json({
      message: 'Código enviado com sucesso',
      codeSentTo: maskedEmail,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors[0].message });
    }
    console.error('Erro ao solicitar recuperação de senha por email:', error);
    res.status(500).json({ error: 'Erro ao processar solicitação' });
  }
}

export async function verifyResetCodeByEmail(req: Request, res: Response) {
  try {
    const { email, codigo } = z
      .object({
        email: z.string().email('Email invalido'),
        codigo: z.string().length(6, 'Código deve ter 6 dígitos'),
      })
      .parse(req.body);

    // Buscar usuário pelo email
    const user = await prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      return res.status(400).json({
        error: 'Código inválido ou expirado',
      });
    }

    // Buscar token válido
    const token = await prisma.passwordResetToken.findFirst({
      where: {
        userId: user.id,
        codigo,
        usado: false,
        expiraEm: {
          gte: new Date(),
        },
      },
      orderBy: { criadoEm: 'desc' },
    });

    if (!token) {
      return res.status(400).json({
        error: 'Código inválido ou expirado',
      });
    }

    // Verificar tentativas (máximo 5)
    if (token.tentativas >= 5) {
      await prisma.passwordResetToken.update({
        where: { id: token.id },
        data: { usado: true },
      });

      return res.status(429).json({
        error: 'Muitas tentativas. Solicite um novo código.',
      });
    }

    // Incrementar tentativas
    await prisma.passwordResetToken.update({
      where: { id: token.id },
      data: { tentativas: token.tentativas + 1 },
    });

    // Gerar token temporário de reset
    const resetToken = jwt.sign(
      {
        tokenId: token.id,
        userId: token.userId,
        type: 'password-reset',
      },
      process.env.JWT_SECRET || 'fallback-secret-change-me',
      { expiresIn: '15m' }
    );

    res.json({
      message: 'Código verificado com sucesso',
      resetToken,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors[0].message });
    }
    console.error('Erro ao verificar código:', error);
    res.status(500).json({ error: 'Erro ao verificar código' });
  }
}
