import { spawn } from 'node:child_process';

export interface FileVersion {
  hash: string;
  mode: number;
  // Clean files can reuse the existing Git blob. Never write objects into Git.
  blob?: string;
  data?: string;
}

// null means absent. false means present but excluded or unsafe to restore.
export type Version = FileVersion | null | false;
export interface Snapshot {
  identity: string;
  files: Record<string, Version>;
  ignored: string[];
}
export interface FileChange {
  path: string;
  current: Version;
  target: Version;
}

// One helper per scan, with the same descriptor-relative path discipline as
// trusted-files. Read actual bytes, including unstaged and untracked work.
// Git's clean/smudge transformations must never change a restored file.
const PROGRAM = String.raw`
import base64, hashlib, json, os, secrets, stat, subprocess, sys
from contextlib import contextmanager

request = json.load(sys.stdin)
root = os.getcwd()
LIMIT = 1024 * 1024

def require(condition):
    if not condition: raise ValueError()

def git(*args):
    return subprocess.check_output(['git', '--no-optional-locks', *args], timeout=3)

def identity(index):
    require(git('rev-parse', '--show-toplevel').rstrip(b'\n') == os.fsencode(root))
    head = git('rev-parse', '--revs-only', 'HEAD')
    branch = git('branch', '--show-current')
    info = os.stat('.')
    return hashlib.sha256(str((info.st_dev, info.st_ino)).encode() + head + branch + index).hexdigest()

def allowed(name):
    parts = name.lower().split('/')
    return (len(parts) < 64 and not any(ord(c) < 32 or ord(c) == 127 for c in name)
        and not any(p in ('', '.', '..', '.git', '.ssh', '.aws', '.gnupg', '.npmrc', '.netrc',
            'credentials', 'credentials.json', 'id_rsa', 'id_ed25519') or p.startswith('.env')
            or p.endswith(('.pem', '.key', '.p12', '.pfx')) for p in parts))

@contextmanager
def parent(name, create=False):
    require(allowed(name))
    fd = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
    try:
        parts = name.split('/')
        for part in parts[:-1]:
            if create:
                try: os.mkdir(part, dir_fd=fd)
                except FileExistsError: pass
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
            try: os.stat('.git', dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError: continue
            raise ValueError()
        yield fd, parts[-1]
    finally:
        os.close(fd)

def read(fd, leaf):
    try:
        info = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
        require(stat.S_ISREG(info.st_mode) and info.st_size <= LIMIT)
        f = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except FileNotFoundError: return None
    with os.fdopen(f, 'rb') as stream:
        info = os.fstat(f)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and not info.st_mode & 0o7000)
        data = stream.read(LIMIT+1)
        require(len(data) <= LIMIT and b'\x00' not in data)
        data.decode()
        return dict(hash=hashlib.sha256(data).hexdigest(), mode=info.st_mode & 0o777, data=data)

def scan():
    index = git('ls-files', '-s', '-z')
    key = identity(index)
    entries = {}
    for entry in index.split(b'\0')[:-1]:
        fields, name = entry.split(b'\t', 1)
        mode, oid, stage = fields.split()
        require(stage == b'0')
        entries[name.decode()] = oid if mode.startswith(b'100') else False
    for name in git('ls-files','--others','--exclude-standard','-z').split(b'\0')[:-1]:
        entries[name.decode()] = None
    # Keep ignored prefixes so a .gitignore change cannot look like creation.
    ignored = git('ls-files','--others','--ignored','--directory','--exclude-standard','-z').decode().split('\0')[:-1]
    require(len(entries) + len(ignored) <= 12000)
    files = {}
    total = dirty = 0
    for name, oid in entries.items():
        try:
            require(oid is not False)
            with parent(name) as (fd, leaf): version = read(fd, leaf)
        except FileNotFoundError: version = None
        except (ValueError, OSError): version = False
        files[name] = version
        if not version: continue
        data = version.pop('data')
        total += len(data)
        if oid and hashlib.new('sha1' if len(oid)==40 else 'sha256', b'blob %d\0' % len(data) + data).hexdigest().encode() == oid:
            version['blob'] = oid.decode()
        else:
            dirty += len(data)
            version['data'] = base64.b64encode(data).decode()
        require(total <= 96*LIMIT and dirty <= 6*LIMIT)
    require(identity(git('ls-files','-s','-z')) == key)
    return dict(identity=key, files=files, ignored=ignored)

def contents(version):
    if version is None: return None
    data = git('cat-file','blob',version['blob']) if 'blob' in version else base64.b64decode(version['data'])
    require(hashlib.sha256(data).hexdigest() == version['hash'])
    return data

def verify(actual, expected):
    require((actual is None and expected is None) or
        (actual and expected and actual['hash'] == expected['hash'] and actual['mode'] == expected['mode']))

def replace(name, expected, target, data):
    with parent(name, create=expected is None) as (fd, leaf):
        if target is None:
            verify(read(fd, leaf), expected)
            os.unlink(leaf, dir_fd=fd)
            return
        tmp = '.fibe-' + secrets.token_hex(16)
        f = os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600, dir_fd=fd)
        try:
            with os.fdopen(f, 'wb') as stream:
                stream.write(data)
                stream.flush()
                os.fchmod(f, target['mode'])
            verify(read(fd, leaf), expected)
            if expected is None:
                os.link(tmp, leaf, src_dir_fd=fd, dst_dir_fd=fd)
            else:
                os.replace(tmp, leaf, src_dir_fd=fd, dst_dir_fd=fd)
                tmp = None
        finally:
            if tmp: os.unlink(tmp, dir_fd=fd)

def restore():
    prepared = []
    for change in request['changes']:
        name, current, target = change['path'], change['current'], change['target']
        try:
            with parent(name) as (fd, leaf): actual = read(fd, leaf)
        except FileNotFoundError: actual = None
        verify(actual, current)
        prepared.append((name, current, target, contents(target), actual and actual['data']))
    require(identity(git('ls-files','-s','-z')) == request['identity'])
    done = []
    try:
        for name, current, target, data, old in prepared:
            replace(name, current, target, data)
            done.append((name, target, current, old))
    except:
        for args in reversed(done):
            try: replace(*args)
            except Exception: pass
        raise
    return True

print(json.dumps(restore() if 'changes' in request else scan(), separators=(',',':')))
`;

type Restore = { identity: string; changes: FileChange[] };

export function worktree(root: string): Promise<Snapshot>;
export function worktree(root: string, restore: Restore): Promise<true>;
export function worktree(
  root: string,
  restore?: Restore,
): Promise<Snapshot | true> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-I', '-c', PROGRAM], {
      cwd: root,
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: restore ? 30000 : 3000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.length > 12 * 1024 * 1024) child.kill();
    });
    child.on('error', reject);
    // A failed helper may close stdin early. Keep the write lock until it exits.
    child.stdin.on('error', () => child.kill());
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error('Checkpoint unavailable'));
      try {
        resolve(JSON.parse(output));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(restore ?? {}));
  });
}
