// בדיקת דפדפן זמנית (ענף CI בלבד): בנייה מלאה, MongoDB בזיכרון, והמסלול השלם — הצעה, תגובת מנהל, אזור אישי.
const path = require('node:path'), fs = require('node:fs'), assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const root = process.cwd()
const { MongoMemoryServer } = require(path.join(root, 'node_modules/mongodb-memory-server-core'))
const mongoose = require(path.join(root, 'node_modules/mongoose'))
const { encode } = require(path.join(root, 'node_modules/next-auth/jwt'))
const { chromium } = require(process.env.PLAYWRIGHT_MODULE)
const out = path.join(root, 'build/book-suggestions'); fs.mkdirSync(out, { recursive: true })
const log = fs.openSync(path.join(out, 'app.log'), 'w')
const PORT = 3457, BASE = `http://localhost:${PORT}`, secret = 'ci-fixture-secret-only'
let mongo, app, browser
// שרת מייל מדומה: רושם את מה שהאתר שולח, ולא מעביר לאף אחד
const mails = []
const smtp = require('node:net').createServer((sock) => {
  let buf = '', data = null, rcpt = []
  const say = (l) => sock.write(l + '\r\n'); say('220 qa'); sock.on('error', () => {})
  sock.on('data', (chunk) => {
    buf += chunk.toString('latin1')
    for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2)
      if (data) { if (line === '.') { mails.push({ rcpt, raw: data.join('\r\n') }); data = null; rcpt = []; say('250 ok') } else data.push(line.replace(/^\.\./, '.')); continue }
      if (/^EHLO/i.test(line)) { say('250-qa'); say('250 AUTH PLAIN') } else if (/^AUTH/i.test(line)) say('235 ok')
      else if (/^RCPT/i.test(line)) { rcpt.push(line); say('250 ok') } else if (/^DATA/i.test(line)) { data = []; say('354 go') }
      else if (/^QUIT/i.test(line)) { say('221 bye'); sock.end() } else say('250 ok')
    }
  })
})
const mailHtml = (raw) => {
  const cut = raw.indexOf('\r\n\r\n'), head = raw.slice(0, cut), body = raw.slice(cut + 4)
  if (/transfer-encoding: base64/i.test(head)) return Buffer.from(body, 'base64').toString('utf8')
  return Buffer.from(body.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8')
}
;(async () => {
  await new Promise((ok) => smtp.listen(3458, '127.0.0.1', ok))
  mongo = await MongoMemoryServer.create()
  const uri = mongo.getUri('qa'); await mongoose.connect(uri)
  const now = new Date()
  const people = { user: { name: 'משתמש בדיקה', email: 'user@example.invalid', role: 'user', roles: [] }, admin: { name: 'מנהל בדיקה', email: 'admin@example.invalid', role: 'admin_books', roles: ['admin_books'] } }
  for (const p of Object.values(people)) p._id = (await mongoose.connection.db.collection('users').insertOne({ ...p, isVerified: true, acceptReminders: true, createdAt: now, updatedAt: now })).insertedId
  const env = { ...process.env, MONGODB_URI: uri, NEXTAUTH_SECRET: secret, NEXTAUTH_URL: BASE, SMTP_HOST: '127.0.0.1', SMTP_PORT: '3458', SMTP_SECURE: 'false', SMTP_USER: 'qa', SMTP_PASS: 'qa', SMTP_FROM: 'qa@example.invalid' }
  const build = spawn('npm', ['run', 'build'], { env, stdio: 'inherit' })
  await new Promise((ok, no) => build.once('exit', (c) => (c === 0 ? ok() : no(new Error('build failed ' + c)))))
  app = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-p', String(PORT)], { env, stdio: ['ignore', log, log] })
  for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/version.json'); break } catch { await new Promise((r) => setTimeout(r, 500)) } }
  browser = await chromium.launch()
  const open = async (p, viewport) => {
    const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 QA Googlebot', viewport, reducedMotion: 'reduce', locale: 'he-IL' })
    await ctx.addCookies([{ name: 'next-auth.session-token', domain: 'localhost', path: '/', value: await encode({ secret, token: { id: String(p._id), role: p.role, roles: p.roles, name: p.name, email: p.email, isVerified: true, acceptReminders: true } }) }])
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); process.exitCode = 1 })
    return page
  }
  const shot = (page, name, opt) => page.screenshot({ path: path.join(out, name + '.png'), ...opt })
  const DESK = { width: 1366, height: 900 }, PHONE = { width: 390, height: 844 }

  const page = await open(people.user, DESK)
  await page.goto(BASE + '/library/books'); await page.getByText('רוצה להציע לנו ספר חדש?').waitFor()
  await page.waitForLoadState('networkidle'); await shot(page, '1-books-page')
  const check = (link) => page.evaluate((l) => fetch('/api/book-suggestions/check-link', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ link: l }) }).then((r) => r.json()), link)
  const results = {}
  for (const link of ['https://hebrewbooks.org/14', 'https://hebrewbooks.org/99999999', 'https://books.google.co.il/books?id=zzzzzzzzzzzz', 'https://archive.org/details/this-does-not-exist-zz9', 'https://www.nli.org.il/he/books/NNL_ALEPH000000000/NLI', 'http://169.254.169.254/latest/meta-data']) { results[link] = (await check(link)).status; console.log('LINK', results[link], link) }
  assert.equal(results['http://169.254.169.254/latest/meta-data'], 'invalid')
  const missing = Object.keys(results).find((l) => results[l] === 'missing'); assert.ok(missing, 'no missing link detected')

  await page.getByRole('button', { name: /לחץ כאן/ }).click()
  const dialog = page.getByRole('dialog'); await dialog.waitFor(); await shot(page, '2-form-top')
  const send = dialog.getByRole('button', { name: /שלח את ההצעה/ })
  await send.click(); assert.equal(await dialog.locator('p[id$="-error"]').count(), 8); await shot(page, '3-form-empty-errors')
  await dialog.getByLabel(/שם הספר/).fill('אחי וראש'); await dialog.getByLabel(/דור המחבר/).fill('אחרונים')
  const link = dialog.getByLabel(/קישור לסריקת/)
  await link.fill(missing); await link.blur(); await dialog.getByText('הקישור לא נמצא באתר. כדאי').waitFor({ timeout: 20000 }); await shot(page, '4-link-missing')
  await dialog.getByRole('checkbox', { name: /בדקתי/ }).check(); await dialog.getByLabel(/כמה עמודים/).fill('4')
  await dialog.getByLabel('כן, הכתב ברור').check(); await dialog.getByLabel('כתב רש"י').check(); await dialog.getByLabel(/כמה זרמי/).fill('2')
  await send.click(); await dialog.getByText('כדי להציע ספר יש לקחת על עצמך לפחות 5 עמודים').waitFor(); await shot(page, '5a-min-pages')
  await dialog.getByLabel(/כמה עמודים/).fill('5')
  const byMail = dialog.getByRole('checkbox', { name: /שלחו לי גם מייל/ }); assert.equal(await byMail.isChecked(), false)
  await byMail.check(); await byMail.scrollIntoViewIfNeeded(); await shot(page, '5-form-bottom')
  await send.click(); await dialog.getByText(/יש לבדוק שהעתקת אותו במלואו/).waitFor({ timeout: 20000 })
  assert.equal(await mongoose.connection.db.collection('booksuggestions').countDocuments(), 0)
  await link.fill('https://hebrewbooks.org/14'); await send.click()
  await page.getByText('ההצעה נשלחה, תודה!').waitFor({ timeout: 20000 }); await shot(page, '6-sent')

  const admin = await open(people.admin, DESK)
  await admin.goto(BASE + '/library/admin'); await admin.waitForLoadState('networkidle'); await shot(admin, '7-admin-dashboard')
  await admin.goto(BASE + '/library/admin/book-suggestions'); await admin.getByRole('heading', { name: /אחי וראש/ }).waitFor(); await shot(admin, '8-admin-list')
  await admin.getByLabel(/תגובה למציע/).fill('תודה רבה! הספר ייכנס בקרוב.'); await admin.getByRole('button', { name: /^אשר/ }).click()
  await admin.getByText('אין הצעות שממתינות').waitFor()
  await admin.getByRole('link', { name: /אושרו/ }).first().click(); await admin.getByText('תודה רבה! הספר ייכנס בקרוב.').waitFor(); await shot(admin, '9-admin-approved')
  for (let i = 0; i < 40 && !mails.length; i++) await new Promise((ok) => setTimeout(ok, 250))
  assert.equal(mails.length, 1); assert.match(mails[0].rcpt.join(), /<user@example\.invalid>/)
  const html = mailHtml(mails[0].raw); assert.ok(html.includes('הספר ייכנס בקרוב') && html.includes(BASE + '/library/dashboard'), 'mail body')
  const letter = await browser.newPage({ viewport: { width: 760, height: 760 } }); await letter.setContent(html); await shot(letter, '9b-mail', { fullPage: true })
  console.log('MAIL OK', mails.length)

  await page.goto(BASE + '/library/dashboard')
  const tile = page.getByRole('button', { name: 'הצעות הספרים שלי, עדכון חדש אחד' }); await tile.waitFor()
  await page.getByRole('button', { name: /לא מעוניין/ }).click(); await page.getByText('פספסת משהו...').waitFor({ state: 'hidden' }); await shot(page, '10-dashboard')
  await tile.click(); await page.getByRole('dialog').getByText('תודה רבה! הספר ייכנס בקרוב.').waitFor(); await page.waitForLoadState('networkidle'); await shot(page, '11-my-suggestions')
  await page.reload(); await page.getByRole('button', { name: 'הצעות הספרים שלי', exact: true }).waitFor()

  for (const [name, width] of [['tablet', 768], ['laptop', 1100]]) {
    const mid = await open(people.user, { width, height: 700 }); await mid.goto(BASE + '/library/books'); await mid.getByText('רוצה להציע לנו ספר חדש?').waitFor(); await mid.waitForLoadState('networkidle'); await shot(mid, `15-${name}`)
  }
  const phone = await open(people.user, PHONE)
  await phone.goto(BASE + '/library/books'); await phone.getByRole('button', { name: /לחץ כאן/ }).scrollIntoViewIfNeeded(); await shot(phone, '12-phone-box')
  await phone.getByRole('button', { name: /לחץ כאן/ }).click(); await phone.getByRole('dialog').waitFor(); await shot(phone, '13-phone-form')
  const phoneAdmin = await open(people.admin, PHONE)
  await phoneAdmin.goto(BASE + '/library/admin/book-suggestions?status=all'); await phoneAdmin.getByRole('heading', { name: /אחי וראש/ }).waitFor(); await shot(phoneAdmin, '14-phone-admin', { fullPage: true })
  const denied = await page.evaluate(() => fetch('/api/admin/book-suggestions').then((r) => r.status)); assert.equal(denied, 403)
  console.log('BROWSER QA PASSED')
})().catch(async (e) => {
  console.error(e); process.exitCode = 1
  for (const c of browser?.contexts() || []) for (const p of c.pages()) await p.screenshot({ path: path.join(out, `failure-${Date.now()}.png`) }).catch(() => {})
}).finally(async () => { await browser?.close(); app?.kill(); smtp.close(); await mongoose.disconnect(); await mongo?.stop(); process.exit() })
