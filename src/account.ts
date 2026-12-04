import { cutUnits } from './util';
import { config } from './config';
import { isAuthSessionMissingError, type Factor, type SupabaseClient } from '@supabase/supabase-js';

/**
 * Account security on top of Supabase Auth: signed-in devices, password changes, authenticator-app
 * two-step verification (TOTP) and passkeys. UI lives in ui/Security.tsx.
 */

export interface DeviceSession {
  id: string;
  created_at: string;
  last_active: string;
  user_agent: string | null;
  ip: string | null;
  aal: string | null;
  is_current: boolean;
}

export interface Passkey {
  id: string;
  friendly_name?: string;
  created_at: string;
  last_used_at?: string;
}

/** A readable error for the UI. */
export class AccountError extends Error {
  constructor(
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

type AnyErr = { message?: string; code?: string | number } | null | undefined;

function fail(error: AnyErr, fallback: string): never {
  const code = typeof error?.code === 'string' ? error.code : undefined;
  throw new AccountError(error?.message || fallback, code);
}

export const passkeysSupported = () => typeof window !== 'undefined' && 'PublicKeyCredential' in window && !!navigator.credentials;

export class AccountSecurity {
  constructor(readonly sb: SupabaseClient) {}

  // ----------------------------- devices -----------------------------

  async listSessions(): Promise<DeviceSession[]> {
    const { data, error } = await this.sb.rpc('list_my_sessions');
    if (error) fail(error, 'Could not load your devices');
    return (data ?? []) as DeviceSession[];
  }

  /** Sign one device out. Its access to notes ends at once; the app there returns to the sign-in page. */
  async revokeSession(id: string) {
    const { error } = await this.sb.rpc('revoke_my_session', { target: id });
    if (error) fail(error, 'Could not sign that device out');
  }

  /** Sign out every device except this one. */
  async signOutOthers() {
    const { error } = await this.sb.auth.signOut({ scope: 'others' });
    if (error) fail(error, 'Could not sign out other devices');
  }

  /**
   * Is this device's session still valid on the server? False once it was signed out from another
   * device (or by a password reset). Null when the server could not be asked (offline).
   */
  async sessionAlive(): Promise<boolean | null> {
    const { error } = await this.sb.auth.getUser();
    if (!error) return true;
    // The server answers "session_not_found" for a revoked session; the client reports it this way.
    if (isAuthSessionMissingError(error)) return false;
    const code = (error as AnyErr)?.code;
    const status = (error as { status?: number }).status;
    if (code === 'session_not_found' || code === 'refresh_token_not_found' || code === 'user_not_found' || status === 401 || status === 403) return false;
    return null;
  }

  // ----------------------------- confirming it's you -----------------------------

  /**
   * When the user last proved who they are on this page: with the password, and with an
   * authenticator code. Risky actions (new passkey, two-step changes, encryption, downloading or
   * deleting the account) need recent proof, so someone who picks up an unlocked device can't
   * quietly take the data or add their own way in. With two-step verification on they need both:
   * a stolen password alone is not enough (see confirmItsYou).
   */
  private passwordAt = 0;
  private codeAt = 0;
  static readonly CONFIRM_WINDOW_MS = 5 * 60_000;

  get passwordRecent() {
    return Date.now() - this.passwordAt < AccountSecurity.CONFIRM_WINDOW_MS;
  }
  get codeRecent() {
    return Date.now() - this.codeAt < AccountSecurity.CONFIRM_WINDOW_MS;
  }

  /**
   * Check the account password without touching this device's session: sign in on the side, then
   * end that extra session straight away.
   */
  async verifyPassword(email: string, password: string, captchaToken?: string) {
    const base = config.supabaseUrl.replace(/\/+$/, '') + '/auth/v1';
    const headers = { apikey: config.supabaseAnonKey, Authorization: `Bearer ${config.supabaseAnonKey}`, 'Content-Type': 'application/json' };
    let res: Response;
    try {
      // With the bot check on, the server wants a token here too (see captcha.ts).
      const body = { email, password, ...(captchaToken ? { gotrue_meta_security: { captcha_token: captchaToken } } : {}) };
      res = await fetch(`${base}/token?grant_type=password`, { method: 'POST', headers, body: JSON.stringify(body) });
    } catch {
      throw new AccountError('Could not reach the server. Check your connection and try again.');
    }
    if (res.status === 429) throw new AccountError('Too many attempts. Wait a minute and try again.', 'over_request_rate_limit');
    if (!res.ok) {
      const code = ((await res.json().catch(() => ({}))) as { error_code?: string }).error_code;
      if (code === 'captcha_failed') throw new AccountError('The bot check failed. Try again.', code);
      throw new AccountError('That password is not right.', 'invalid_credentials');
    }
    const { access_token } = (await res.json()) as { access_token?: string };
    // Kept for a few minutes (then ended): its token shows the server a sign-in made just now, which
    // deleting the account requires. A newer check replaces it.
    this.endFreshSession();
    if (access_token) {
      const timer = setTimeout(() => this.endFreshSession(), AccountSecurity.CONFIRM_WINDOW_MS);
      this.fresh = { token: access_token, timer };
    }
    this.passwordAt = Date.now();
  }

  /** The side session from the last password check, while it is recent. */
  private fresh: { token: string; timer: ReturnType<typeof setTimeout> } | null = null;

  private endFreshSession() {
    const f = this.fresh;
    if (!f) return;
    this.fresh = null;
    clearTimeout(f.timer);
    const base = config.supabaseUrl.replace(/\/+$/, '') + '/auth/v1';
    void fetch(`${base}/logout?scope=local`, { method: 'POST', headers: { apikey: config.supabaseAnonKey, Authorization: `Bearer ${f.token}` } }).catch(() => {});
  }

  /**
   * Call a database function as the session that shows the most recent proof it's you: after an
   * authenticator code, this device's session (the code is recorded in it); after a password check,
   * the side session made by that check.
   */
  private async rpcAsConfirmed<T>(fn: string): Promise<{ data: T | null; error: AnyErr }> {
    const token = !this.codeRecent && this.passwordRecent ? this.fresh?.token : undefined;
    if (!token) {
      const { data, error } = await this.sb.rpc(fn);
      return { data: (data as T) ?? null, error };
    }
    const url = config.supabaseUrl.replace(/\/+$/, '') + '/rest/v1/rpc/' + fn;
    let res: Response;
    try {
      res = await fetch(url, { method: 'POST', headers: { apikey: config.supabaseAnonKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' });
    } catch {
      return { data: null, error: { message: 'Could not reach the server. Check your connection and try again.' } };
    }
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      // Not JSON (a proxy or gateway error page).
      return { data: null, error: { message: res.ok ? 'The server sent an unexpected answer. Try again.' : `The server could not be reached properly (${res.status}). Try again.` } };
    }
    return res.ok ? { data: body as T, error: null } : { data: null, error: body as AnyErr };
  }

  /** Prove it's you with a code from an authenticator app (two-step verification users). */
  async confirmWithCode(factorId: string, code: string) {
    await this.verifyCode(factorId, code);
  }

  // ----------------------------- password -----------------------------

  /**
   * Set a new password and, by default, sign out every other device. Needs proof: the current
   * password (checked here, and by the server too when "require current password" is on), or the
   * code from `sendPasswordCode()` for accounts that never had a password.
   */
  async changePassword(
    password: string,
    proof: { currentPassword: string; email: string; captchaToken?: string } | { nonce: string },
    opts: { signOutOthers?: boolean } = {},
  ) {
    if ('currentPassword' in proof) await this.verifyPassword(proof.email, proof.currentPassword, proof.captchaToken);
    const { error } = await this.sb.auth.updateUser(
      'currentPassword' in proof ? { password, current_password: proof.currentPassword } : { password, nonce: proof.nonce },
    );
    if (error) {
      const code = (error as AnyErr)?.code;
      if (code === 'reauthentication_needed' || code === 'reauth_nonce_missing') {
        await this.sendPasswordCode();
        throw new AccountError('For your security we emailed you a confirmation code as well. Enter it to change your password.', 'reauthentication_needed');
      }
      if (code === 'reauthentication_not_valid' || code === 'otp_expired') fail(error, 'That code is not right or has expired.');
      if (code === 'same_password') fail(error, 'The new password must be different from the current one.');
      fail(error, 'Could not change the password');
    }
    if (opts.signOutOthers !== false) await this.signOutOthers();
  }

  /** Email a one-time code that authorises a password change (for accounts without a password). */
  async sendPasswordCode() {
    const { error } = await this.sb.auth.reauthenticate();
    if (error) fail(error, 'Could not send a confirmation code');
  }

  // ----------------------------- authenticator apps (TOTP) -----------------------------

  async authenticators(): Promise<Factor[]> {
    const { data, error } = await this.sb.auth.mfa.listFactors();
    if (error) fail(error, 'Could not load two-step verification');
    return data.totp;
  }

  /** Remove half-finished enrollments (they count towards the per-user limit). */
  private async dropUnverified() {
    const { data } = await this.sb.auth.mfa.listFactors();
    for (const f of data?.all ?? []) if (f.factor_type === 'totp' && f.status !== 'verified') await this.sb.auth.mfa.unenroll({ factorId: f.id });
  }

  /** Start adding an authenticator app: returns the QR code and secret to show. */
  async startAuthenticator(name: string) {
    await this.dropUnverified();
    const { data, error } = await this.sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: name, issuer: 'Lineboard' });
    if (error) fail(error, 'Could not start two-step verification');
    return { factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret, uri: data.totp.uri };
  }

  /** Confirm a code from the app. For a new authenticator this turns it on (and signs out other devices). */
  async verifyCode(factorId: string, code: string) {
    const { error } = await this.sb.auth.mfa.challengeAndVerify({ factorId, code: code.replace(/\s/g, '') });
    if (error) {
      const c = (error as AnyErr)?.code;
      if (c === 'mfa_verification_failed' || c === 'invalid_credentials') throw new AccountError('That code is not right. Codes change every 30 seconds; try the current one.', c);
      fail(error, 'Could not verify the code');
    }
    this.codeAt = Date.now(); // a fresh code is proof too (at sign-in, or when turning two-step on)
  }

  async cancelAuthenticator(factorId: string) {
    await this.sb.auth.mfa.unenroll({ factorId });
  }

  async removeAuthenticator(factorId: string) {
    const { error } = await this.sb.auth.mfa.unenroll({ factorId });
    if (error) fail(error, 'Could not remove the authenticator');
  }

  /** Signed in with password or passkey only, while the account requires a second step. */
  async needsSecondStep(): Promise<boolean> {
    const { data, error } = await this.sb.auth.mfa.getAuthenticatorAssuranceLevel();
    if (error) return false;
    return data.nextLevel === 'aal2' && data.currentLevel !== 'aal2';
  }

  // ----------------------------- deleting the account -----------------------------

  /**
   * Delete the account for good: its picture files first (the database cannot remove storage
   * files), then the user, which removes every notebook, note, stroke, setting, key, passkey,
   * authenticator and device with it. The caller confirms identity first (confirmItsYou).
   */
  async deleteAccount(userId: string) {
    // The server only deletes an account for a sign-in or confirmation from the last few minutes.
    // Ask it first, so the pictures are not removed for a deletion it would then refuse.
    const { data: recent, error: re0 } = await this.rpcAsConfirmed<boolean>('recently_authenticated');
    if (re0 && !/function .*recently_authenticated|PGRST202/i.test(`${re0.message} ${re0.code}`)) fail(re0, 'Could not delete your account');
    if (!re0 && recent === false) this.needConfirmAgain();
    const bucket = this.sb.storage.from('images');
    for (let round = 0; round < 1000; round++) {
      const { data, error } = await bucket.list(userId, { limit: 1000 });
      if (error) {
        if (/bucket not found/i.test(error.message ?? '')) break; // pictures were never set up
        fail(error as AnyErr, 'Could not remove your pictures');
      }
      const names = (data ?? []).filter((f) => f.name && f.id !== null).map((f) => `${userId}/${f.name}`);
      if (!names.length) break;
      const { data: removed, error: re } = await bucket.remove(names);
      if (re) fail(re as AnyErr, 'Could not remove your pictures');
      // Nothing removed (the files are listed but cannot be deleted): stop instead of listing them again and again.
      if (!removed?.length) throw new AccountError('Could not remove your pictures. Try again later.');
    }
    const { error } = await this.rpcAsConfirmed<null>('delete_my_account');
    if (error) {
      if (/function .*delete_my_account|PGRST202/i.test(`${error.message} ${error.code}`))
        throw new AccountError('Account deletion needs a database update: the site operator re-runs supabase/schema.sql.');
      if (/recent sign-in/i.test(error.message ?? '')) this.needConfirmAgain();
      fail(error, 'Could not delete your account');
    }
    this.endFreshSession();
  }

  /** The server wants a fresh proof: forget the earlier ones so the next try asks again. */
  private needConfirmAgain(): never {
    this.passwordAt = this.codeAt = 0;
    this.endFreshSession();
    throw new AccountError('For your security, confirm it’s you again, then delete the account.', 'reauthentication_needed');
  }

  // ----------------------------- passkeys -----------------------------

  async passkeys(): Promise<Passkey[]> {
    const { data, error } = await this.sb.auth.passkey.list();
    if (error) fail(error, 'Passkeys are not available on this server');
    return data ?? [];
  }

  async addPasskey(name: string) {
    const { data, error } = await this.sb.auth.registerPasskey();
    if (error) fail(error, 'Could not add the passkey');
    if (name && data?.id) await this.sb.auth.passkey.update({ passkeyId: data.id, friendlyName: cutUnits(name, 120) });
  }

  async renamePasskey(id: string, name: string) {
    const { error } = await this.sb.auth.passkey.update({ passkeyId: id, friendlyName: cutUnits(name, 120) });
    if (error) fail(error, 'Could not rename the passkey');
  }

  async removePasskey(id: string) {
    const { error } = await this.sb.auth.passkey.delete({ passkeyId: id });
    if (error) fail(error, 'Could not remove the passkey');
  }
}

/** "Chrome on Android" from a user-agent string. */
export function describeDevice(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /SamsungBrowser/.test(ua)
      ? 'Samsung Internet'
      : /OPR\/|Opera/.test(ua)
        ? 'Opera'
        : /Firefox\/|FxiOS/.test(ua)
          ? 'Firefox'
          : /Chrome\/|CriOS/.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua)
              ? 'Safari'
              : 'Browser';
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPad/.test(ua)
      ? 'iPad'
      : /iPhone|iPod/.test(ua)
        ? 'iPhone'
        : /CrOS/.test(ua)
          ? 'ChromeOS'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Mac OS X|Macintosh/.test(ua)
              ? 'Mac'
              : /Linux/.test(ua)
                ? 'Linux'
                : '';
  return os ? `${browser} on ${os}` : browser;
}
