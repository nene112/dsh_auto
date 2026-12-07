/**
 * Password-based SSH provisioning for a new fleet member (Windows targets).
 *
 * The caller supplies host/user/password once. The password never touches disk:
 * it lives in the ssh child's environment, and a tiny static askpass script
 * echoes it back when OpenSSH asks. The kit is uploaded over the same SSH
 * connection, installed with install.ps1, and (optionally) the target DSH is
 * restarted through its own start.ps1.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const KIT_FILES = [
  'index.js',
  'client.js',
  'provision.js',
  'package.json',
  'cordis.patch.yml',
  'install.ps1',
  'doctor.ps1',
  'fleet-hub.mjs',
  'icon.svg',
  'locale/en.json',
  'locale/zh.json',
]

function psEncoded(script) {
  return Buffer.from(`$ProgressPreference='SilentlyContinue'; ${script}`, 'utf16le').toString('base64')
}

function askpassDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-fleet-ssh-'))
  writeFileSync(
    join(dir, 'askpass.cmd'),
    '@echo off\r\npowershell -NoProfile -Command "[Console]::Out.Write($env:DSH_FLEET_SSH_PASS)"\r\n',
    'ascii',
  )
  return dir
}

/** Run one ssh command, returning stdout/stderr/exit code. */
export function sshExec({ host, user, port, password, command, input, timeoutMs = 90000, askpass, keyPath }) {
  return new Promise((resolve, reject) => {
    const args = [
      '-p', String(port || 22),
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ConnectTimeout=12',
    ]
    if (keyPath) {
      args.push('-i', keyPath, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes')
    } else {
      args.push('-o', 'PreferredAuthentications=password', '-o', 'PubkeyAuthentication=no', '-o', 'NumberOfPasswordPrompts=1')
    }
    args.push(`${user}@${host}`, command)
    const env = keyPath
      ? { ...process.env }
      : {
          ...process.env,
          SSH_ASKPASS: join(askpass, 'askpass.cmd'),
          SSH_ASKPASS_REQUIRE: 'force',
          DISPLAY: ':0',
          DSH_FLEET_SSH_PASS: password,
        }
    const child = spawn('ssh', args, { env, windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`ssh timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

function winCommand(script) {
  return `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${psEncoded(script)}`
}

/** Upload one file to an absolute remote path (base64 over stdin). */
async function uploadFile(session, remotePath, localPath) {
  const data = readFileSync(localPath).toString('base64')
  const script = [
    `$p = '${remotePath.replace(/'/g, "''")}'`,
    'New-Item -ItemType Directory -Force -Path (Split-Path $p -Parent) | Out-Null',
    '$b = [Console]::In.ReadToEnd()',
    '[IO.File]::WriteAllBytes($p, [Convert]::FromBase64String($b))',
  ].join('; ')
  const result = await session.run(winCommand(script), data)
  if (result.code !== 0) throw new Error(`upload ${remotePath} failed: ${result.stderr || result.stdout}`)
}

/**
 * Provision one Windows machine.
 * @returns {Promise<{steps: string[], dshBin: string, restarted: boolean}>}
 */
export async function provisionWindows({ host, port, user, password, name, kitDir, restart, onStep }) {
  const askpass = askpassDir()
  const steps = []
  const step = (message) => {
    steps.push(message)
    onStep?.(message)
  }
  const session = {
    run: (command, input) => sshExec({ host, user, port, password, command, input, askpass }),
  }

  try {
    step('连接 SSH…')
    const probe = await session.run(winCommand('$env:OS'))
    if (probe.code !== 0) {
      throw new Error(`SSH 登录失败：${(probe.stderr || probe.stdout).trim() || `exit ${probe.code}`}`)
    }
    if (!/Windows_NT/i.test(probe.stdout)) {
      throw new Error('目标不是 Windows（当前只支持 Windows 目标的自动配置）')
    }
    step('SSH 登录成功（Windows）')

    const homeProbe = await session.run(winCommand('$env:USERPROFILE'))
    const remoteHome = homeProbe.stdout.trim()
    if (!remoteHome) throw new Error('无法读取目标用户目录')
    const kitRemote = `${remoteHome}\\.dsh\\plugins\\dsh-fleet`
    step(`目标目录：${kitRemote}`)

    for (const file of KIT_FILES) {
      const local = join(kitDir, file)
      const remote = `${kitRemote}\\${file.replace(/\//g, '\\')}`
      await uploadFile(session, remote, local)
    }
    step(`已上传 ${KIT_FILES.length} 个文件`)

    step('查找目标机的 DSH 安装…')
    const findScript = [
      '$c = New-Object System.Collections.Generic.List[string]',
      "$p = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'dsh\\\\lib\\\\bin\\.js' } | Select-Object -First 1",
      'if ($p) { $m = [regex]::Match($p.CommandLine, \'([A-Za-z]:\\\\[^"]*?dsh\\\\lib\\\\bin\\.js)\'); if ($m.Success) { $c.Add($m.Groups[1].Value) } }',
      'foreach ($b in @("$env:ProgramFiles\\nodejs\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js", "$env:USERPROFILE\\deepseek-harness\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js", "D:\\deepseek-harness\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js")) { $c.Add($b) }',
      "$hit = $c | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1",
      'if ($hit) { $hit }',
    ].join('; ')
    const findResult = await session.run(winCommand(findScript))
    const dshBin = findResult.stdout.trim().split(/\r?\n/).pop()
    if (!dshBin) throw new Error('目标机没找到 DSH 安装（找不到 @deepseek-ai/dsh 的 bin.js）')
    step(`DSH：${dshBin}`)

    step('安装 Fleet 插件…')
    const installArgs = [`-DshBin '${dshBin.replace(/'/g, "''")}'`]
    if (name) installArgs.push(`-Name '${name.replace(/'/g, "''")}'`)
    const installScript = `& '${(kitRemote + '\\install.ps1').replace(/'/g, "''")}' ${installArgs.join(' ')}`
    const installed = await session.run(winCommand(installScript), undefined, 180000)
    const installOut = `${installed.stdout}\n${installed.stderr}`.trim()
    if (installed.code !== 0) throw new Error(`安装失败：${installOut.split(/\r?\n/).slice(-8).join('\n')}`)
    step('插件已安装并写入配置')

    let restarted = false
    if (restart) {
      step('重启目标 DSH…')
      const deployDir = dirname(dirname(dirname(dirname(dshBin))))
      const restartScript = [
        `$start = Join-Path '${deployDir.replace(/'/g, "''")}' 'start.ps1'`,
        'if (-not (Test-Path $start)) { throw "no start.ps1 at $start" }',
        "$p = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'dsh\\\\lib\\\\bin\\.js web' } | Select-Object -First 1",
        'if ($p) { Stop-Process -Id $p.ProcessId -Force; Start-Sleep -Seconds 2 }',
        "Start-Process -FilePath 'powershell' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',\"`\"$start`\"\" -WindowStyle Hidden",
        "'restarted'",
      ].join('; ')
      const restartedResult = await session.run(winCommand(restartScript))
      if (restartedResult.code !== 0 || !/restarted/.test(restartedResult.stdout)) {
        step(`重启失败（可手动重启）：${(restartedResult.stderr || restartedResult.stdout).trim().slice(0, 300)}`)
      } else {
        restarted = true
        step('目标 DSH 已重启')
      }
    }

    return { steps, dshBin, restarted }
  } finally {
    rmSync(askpass, { recursive: true, force: true })
  }
}

/** Generate an ed25519 keypair under ~/.ssh and lock the private key down. */
export function generateSshKey({ name }) {
  const safe = String(name || 'dsh-fleet').replace(/[^A-Za-z0-9._-]/g, '-')
  const dir = join(homedir(), '.ssh')
  mkdirSync(dir, { recursive: true })
  const privatePath = join(dir, safe)
  if (existsSync(privatePath)) throw new Error(`密钥已存在：${privatePath}`)
  const result = spawnSync(
    'ssh-keygen',
    ['-t', 'ed25519', '-f', privatePath, '-N', '', '-C', `${safe}@dsh-fleet`],
    { encoding: 'utf8', windowsHide: true },
  )
  if (result.status !== 0) throw new Error(`ssh-keygen 失败：${(result.stderr || result.stdout || '').trim()}`)
  // Windows has no chmod; restrict the file to the current user instead.
  if (process.platform === 'win32') {
    try {
      execFileSync('icacls', [privatePath, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], { windowsHide: true })
    } catch {
      /* best effort: the file is still only readable by the profile owner */
    }
  }
  return { privatePath, publicKey: readFileSync(`${privatePath}.pub`, 'utf8').trim() }
}

/**
 * Append a public key to a Linux server's ~/.ssh/authorized_keys.
 * Idempotent: an already-present key is reported instead of duplicated.
 */
export async function installAuthorizedKey({ host, port, user, password, keyPath, publicKey }) {
  const key = String(publicKey || '').trim()
  if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+)\s+\S+/.test(key)) {
    throw new Error('公钥格式不正确（应以 ssh-ed25519 / ssh-rsa / ecdsa- 开头）')
  }
  const askpass = keyPath ? null : askpassDir()
  const run = (command, input) => sshExec({ host, user, port, password, keyPath, command, input, askpass, timeoutMs: 60000 })

  try {
    const probe = await run('uname -s')
    if (probe.code !== 0) throw new Error(`SSH 登录失败：${(probe.stderr || probe.stdout).trim() || `exit ${probe.code}`}`)
    if (/windows/i.test(probe.stdout)) throw new Error('目标是 Windows；这个流程目前只支持 Linux 服务器')

    const encoded = Buffer.from(`${key}\n`).toString('base64')
    const script = [
      `printf %s '${encoded}' | base64 -d > /tmp/dshfleet.pub`,
      'mkdir -p ~/.ssh && chmod 700 ~/.ssh',
      'touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys',
      'if grep -qF -f /tmp/dshfleet.pub ~/.ssh/authorized_keys; then echo EXISTS; else cat /tmp/dshfleet.pub >> ~/.ssh/authorized_keys; echo ADDED; fi',
      'rm -f /tmp/dshfleet.pub',
      'ssh-keygen -lf ~/.ssh/authorized_keys | tail -n 1',
    ].join(' && ')

    const result = await run(script)
    if (result.code !== 0) {
      throw new Error(`写入 authorized_keys 失败：${(result.stderr || result.stdout).trim().slice(0, 300)}`)
    }
    const lines = result.stdout.trim().split(/\r?\n/)
    const fingerprint = lines[lines.length - 1] || ''
    const state = lines.some((line) => line.trim() === 'ADDED') ? 'added' : 'exists'
    return { state, fingerprint, user, host }
  } finally {
    if (askpass) rmSync(askpass, { recursive: true, force: true })
  }
}

