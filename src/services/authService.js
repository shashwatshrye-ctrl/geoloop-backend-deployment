import { createClient } from '@supabase/supabase-js'
import { createAuthClient } from '../config/supabase.js'
import { AuthAppError, mapAuthError, mapConfigError } from '../utils/authErrors.js'
import bcrypt from 'bcrypt'
import { sendEmail } from './emailService.js'
import { assertOtpRequestAllowed, claimOtpAttempt, generateOtp, OtpError } from './otpService.js'
import { settings } from '../config/settings.js'
import { verifyGoogleIdToken } from './googleTokenService.js'
import { createRateLimiter } from '../utils/rateLimiter.js'
import { nextFreeUsername, usernameBase } from '../utils/usernames.js'

function getServiceRoleClient() {
  const url = process.env.SUPABASE_URL
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY

  if (!url || !serviceRoleKey) {
    throw mapConfigError()
  }

  return createClient(url, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  })
}

function sanitizeUser(user) {
  if (!user) return null

  return {
    id: user.id,
    email: user.email,
    created_at: user.created_at,
  }
}

async function createProfileAndStats(adminClient, userId, email, username) {
  const { data: profile, error: profileError } = await adminClient
    .from('profiles')
    .insert({
      id: userId,
      username,
      email,
    })
    .select()
    .single()

  if (profileError) {
    throw mapAuthError(profileError)
  }

  const { data: stats, error: statsError } = await adminClient
    .from('user_stats')
    .insert({ user_id: userId })
    .select()
    .single()

  if (statsError) {
    await adminClient.from('profiles').delete().eq('id', userId)
    throw mapAuthError(statsError)
  }

  return { profile, stats }
}

export async function signup({ email, password, username }) {
  try {
    const adminClient = getServiceRoleClient()

    const { data: authData, error: authError } = await createAuthClient().auth.signUp({
      email,
      password,
      options: {
        data: { username },
      },
    })

    if (authError) {
      throw mapAuthError(authError)
    }

    const user = authData.user

    if (!user) {
      throw new AuthAppError(
        'Authentication failed. Please try again.',
        500,
        'AUTH_FAILED'
      )
    }

    try {
      const { profile, stats } = await createProfileAndStats(
        adminClient,
        user.id,
        email,
        username
      )

      return {
        user: sanitizeUser(user),
        profile,
        stats,
      }
    } catch (error) {
      await adminClient.auth.admin.deleteUser(user.id)
      throw mapAuthError(error)
    }
  } catch (error) {
    console.error('RAW LOGIN ERROR:')
    console.error(error)

    if (error instanceof AuthAppError) {
      throw error
    }

    throw mapAuthError(error)
  }
}

// Profile and stats for a user who signed in with a provider (Google), where
// there is no signup-init/complete. Safe to call twice. Never deletes the auth user.
export async function completeSocialSignup({ userId, email, username }) {
  const adminClient = getServiceRoleClient()

  const { data: existing, error: existingError } = await adminClient
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .maybeSingle()

  if (existingError) throw mapAuthError(existingError)
  if (existing) return { profile: existing }

  // ilike so names differing only by case are refused; _ is a LIKE wildcard.
  const { data: taken, error: takenError } = await adminClient
    .from('profiles')
    .select('id')
    .ilike('username', username.replace(/_/g, '\\_'))
    .limit(1)

  if (takenError) throw mapAuthError(takenError)
  if (taken.length) {
    throw new AuthAppError('Username is already taken', 409, 'USERNAME_TAKEN')
  }

  return createProfileAndStats(adminClient, userId, email, username)
}

const googleRateWindowMs = settings.googleAuth.rateWindowMinutes * 60 * 1000
const googleAccountLimiter = createRateLimiter({
  windowMs: googleRateWindowMs,
  max: settings.googleAuth.maxPerAccount,
})
const googleFailureLimiter = createRateLimiter({
  windowMs: googleRateWindowMs,
  max: settings.googleAuth.maxFailuresPerIp,
})

async function findProfile(adminClient, userId) {
  const { data, error } = await adminClient
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .maybeSingle()

  if (error) throw mapAuthError(error)
  return data
}

// Creates the profile and stats on a first Google sign-in, with a username made
// from the Google name. Does nothing when the user already has a profile.
async function ensureGoogleProfile({ userId, email, name }) {
  const adminClient = getServiceRoleClient()
  if (await findProfile(adminClient, userId)) return

  const base = usernameBase(name)
  for (let attempt = 1; ; attempt++) {
    // Shortened so numbered variants of a 20-character name are found too
    const { data: similar, error } = await adminClient
      .from('profiles')
      .select('username')
      .ilike('username', `${base.slice(0, 16).replace(/_/g, '\\_')}%`)
    if (error) throw mapAuthError(error)

    const username = nextFreeUsername(base, similar.map((row) => row.username))
    try {
      await createProfileAndStats(adminClient, userId, email, username)
      return
    } catch (createError) {
      // A second request for the same user got there first
      if (await findProfile(adminClient, userId)) return
      // Someone else took the name between the check and the insert
      if (createError.code !== 'USERNAME_TAKEN' || attempt >= 5) throw createError
    }
  }
}

export async function loginWithGoogle({ idToken, ip }) {
  googleFailureLimiter.check(ip)

  let google
  try {
    google = await verifyGoogleIdToken(idToken)
  } catch (error) {
    if (error.statusCode === 401) googleFailureLimiter.hit(ip)
    throw error
  }

  googleAccountLimiter.check(google.sub)
  googleAccountLimiter.hit(google.sub)

  // Supabase links the sign-in to an existing account with the same verified email
  const { data, error } = await createAuthClient().auth.signInWithIdToken({ provider: 'google', token: idToken })

  if (error || !data?.session) {
    console.error('[google-auth] Supabase rejected the sign-in:', error?.code || error?.status || 'no session')
    throw mapAuthError(error)
  }

  await ensureGoogleProfile({
    userId: data.user.id,
    email: data.user.email,
    name: google.name,
  })

  return {
    user: sanitizeUser(data.user),
    session: data.session,
  }
}

export async function login({ email, password }) {
  try {
    const { data, error } = await createAuthClient().auth.signInWithPassword({
      email,
      password,
    })

    if (error) {
      throw mapAuthError(error)
    }

    return {
      user: sanitizeUser(data.user),
      session: data.session,
    }
  } catch (error) {
    if (error instanceof AuthAppError) {
      throw error
    }
    throw mapAuthError(error)
  }
}

export async function logout() {
  return {
    message: 'Logout is handled on the client. Clear the local token/session.',
  }
}

const MAX_RESET_ATTEMPTS = settings.passwordReset.maxAttempts
const MAX_DAILY_RESET_ATTEMPTS = settings.passwordReset.maxDailyAttempts
const resetDayStart = () => new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

// The account's reset codes from the last 24 hours, newest first. Throws once
// their guesses reach the daily limit: codes are only 4 digits, so without it an
// attacker could keep requesting codes and guessing.
async function recentResetCodes(adminClient, email) {
  const { data, error } = await adminClient
    .from('otp_codes')
    .select('*')
    .eq('email', email)
    .eq('otp_type', 'password_reset')
    .gt('created_at', resetDayStart())
    .order('created_at', { ascending: false })

  if (error) throw mapAuthError(error)

  const guesses = data.reduce((total, row) => total + row.attempts, 0)
  if (guesses >= MAX_DAILY_RESET_ATTEMPTS) {
    throw new AuthAppError(
      'Too many wrong codes for this account. Try again in 24 hours.',
      429,
      'RESET_LOCKED'
    )
  }
  return data
}

export async function requestPasswordReset(email) {
  try {
    email = email.toLowerCase().trim()

    try {
      assertOtpRequestAllowed(email, 'password_reset')
    } catch (limitError) {
      if (limitError instanceof OtpError) {
        throw new AuthAppError(limitError.message, limitError.statusCode, limitError.code)
      }
      throw limitError
    }

    const adminClient = getServiceRoleClient()

    // TODO: the 404 below lets callers discover which emails have accounts
    // (account enumeration). Kept for now because the app may rely on it;
    // switch to a uniform 200 response once the client is updated.

    const { data: profile, error: profileErr } = await adminClient
      .from('profiles')
      .select('id')
      .eq('email', email)
      .single()

    if (profileErr || !profile) {
      throw new AuthAppError(
        'No account found with this email address',
        404,
        'USER_NOT_FOUND'
      )
    }

    await recentResetCodes(adminClient, email)

    const otpCode = generateOtp()
    const hashedOtp = await bcrypt.hash(otpCode, settings.otp.bcryptRounds)
    const expiresAt = new Date(Date.now() + settings.passwordReset.expiryMinutes * 60 * 1000).toISOString()

    // Only the newest reset code is valid. Older ones are kept for a day, so
    // their guesses still count towards the daily limit.
    const { error: expireErr } = await adminClient
      .from('otp_codes')
      .update({ expires_at: new Date().toISOString() })
      .eq('email', email)
      .eq('otp_type', 'password_reset')
      .gt('expires_at', new Date().toISOString())
    if (expireErr) throw mapAuthError(expireErr)

    await adminClient
      .from('otp_codes')
      .delete()
      .eq('email', email)
      .eq('otp_type', 'password_reset')
      .lt('created_at', resetDayStart())

    const { error: otpErr } = await adminClient
      .from('otp_codes')
      .insert({
        email,
        otp_code: hashedOtp,
        otp_type: 'password_reset',
        verified: false,
        attempts: 0,
        expires_at: expiresAt
      })

    if (otpErr) throw mapAuthError(otpErr)

    try {
      await sendEmail({
        fromName: 'GeoLoop Support',
        to: email,
        subject: 'GeoLoop - Password Reset Verification Code',
        text: `Your password reset verification code is: ${otpCode}. It expires in ${settings.passwordReset.expiryMinutes} minutes.`,
        html: `<p>Your password reset verification code is: <strong>${otpCode}</strong>.</p><p>It expires in ${settings.passwordReset.expiryMinutes} minutes.</p>`,
      })
    } catch (emailError) {
      throw new AuthAppError(emailError.message, emailError.statusCode, emailError.code)
    }

    return true
  } catch (error) {
    if (error instanceof AuthAppError) throw error
    throw mapAuthError(error)
  }
}

export async function completePasswordReset(email, otpCode, newPassword) {
  try {
    email = email.toLowerCase().trim()
    const adminClient = getServiceRoleClient()

    // Use up an attempt before checking the code. If another guess got there
    // first, look again, so guesses sent together can't share one attempt.
    let latestRecord
    do {
      [latestRecord] = await recentResetCodes(adminClient, email)

      if (!latestRecord || new Date(latestRecord.expires_at) <= new Date()) {
        throw new AuthAppError(
          'Invalid or expired reset code',
          400,
          'INVALID_OTP'
        )
      }

      if (latestRecord.attempts >= MAX_RESET_ATTEMPTS) {
        throw new AuthAppError(
          'Too many incorrect attempts. Request a new code.',
          429,
          'OTP_ATTEMPTS_EXCEEDED'
        )
      }
    } while (!(await claimOtpAttempt(latestRecord)))

    const isValid = await bcrypt.compare(String(otpCode), latestRecord.otp_code)
    if (!isValid) {
      throw new AuthAppError(
        'Invalid verification code',
        400,
        'INVALID_OTP'
      )
    }

    const { data: profile, error: profileErr } = await adminClient
      .from('profiles')
      .select('id')
      .eq('email', email)
      .single()

    if (profileErr || !profile) {
      throw new AuthAppError('Invalid or expired reset code', 400, 'INVALID_OTP')
    }

    const { error: authErr } = await adminClient.auth.admin.updateUserById(
      profile.id,
      { password: newPassword }
    )

    if (authErr) throw mapAuthError(authErr)

    await adminClient
      .from('otp_codes')
      .delete()
      .eq('email', email)
      .eq('otp_type', 'password_reset')

    return true
  } catch (error) {
    if (error instanceof AuthAppError) throw error
    throw mapAuthError(error)
  }
}

export async function refreshSession(refreshToken) {
  try {
    const { data, error } = await createAuthClient().auth.refreshSession({ refresh_token: refreshToken })

    if (error) {
      throw new AuthAppError('Invalid or expired refresh token', 401, 'INVALID_REFRESH_TOKEN')
    }

    if (!data.session) {
      throw new AuthAppError('Session refresh returned no session', 401, 'REFRESH_FAILED')
    }

    return {
      user: sanitizeUser(data.user),
      session: data.session,
    }
  } catch (error) {
    if (error instanceof AuthAppError) throw error
    throw mapAuthError(error)
  }
}
