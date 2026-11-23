// Generates a VAPID key pair for Web Push and stores it in ./.env (never printed, never committed).
// Usage: npm run push:keys [-- --force]
import { createRequire } from 'node:module';
const webpush = createRequire(import.meta.url)('web-push');
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
const file = '.env', force = process.argv.includes('--force');
let env = existsSync(file) ? readFileSync(file, 'utf8') : '';
const has = (k) => new RegExp(`^${k}=.+`, 'm').test(env);
if (has('VAPID_PUBLIC_KEY') && has('VAPID_PRIVATE_KEY') && !force) { console.log('VAPID keys already present in .env — left unchanged (use --force to replace; existing subscriptions would stop working).'); process.exit(0); }
const k = webpush.generateVAPIDKeys();
const set = (key, val) => { env = new RegExp(`^${key}=.*$`, 'm').test(env) ? env.replace(new RegExp(`^${key}=.*$`, 'm'), `${key}=${val}`) : env + (env.endsWith('\n') || !env ? '' : '\n') + `${key}=${val}\n`; };
const base = (env.match(/^BASE_URL=(.+)$/m) ?? [])[1] ?? 'https://localhost';
set('VAPID_PUBLIC_KEY', k.publicKey); set('VAPID_PRIVATE_KEY', k.privateKey);
if (!has('VAPID_SUBJECT')) set('VAPID_SUBJECT', base.trim());
if (!/^PUSH_DIGEST=/m.test(env)) set('PUSH_DIGEST', '0');
writeFileSync(file, env); try { chmodSync(file, 0o600); } catch {}
console.log('VAPID keys written to .env (not shown). Restart the server, then enable notifications in Settings on the phone.');
