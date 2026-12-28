import http from 'node:http'

/**
 * Client Docker minimal : la liste des conteneurs et leurs logs, rien d'autre.
 * En prod il parle au proxy de socket (DOCKER_URL). En local, au socket directement.
 */
const DOCKER_URL = process.env.DOCKER_URL
const SOCKET = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock'

const TIMEOUT_MS = 15_000
/** Un service très bavard ne doit pas remplir la mémoire. */
const MAX_BYTES = 10 * 1024 * 1024

export interface Container {
  id: string
  name: string
  image: string
  state: string
  status: string
  project: string | null
}

export interface LogLine { time: string; stream: 'out' | 'err'; text: string }

function get(path: string): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const base = DOCKER_URL ? new URL(DOCKER_URL) : null
    const req = http.get({
      ...(base ? { host: base.hostname, port: base.port } : { socketPath: SOCKET }),
      path,
      timeout: TIMEOUT_MS,
    }, (res) => {
      if (res.statusCode === 200) return resolve(res)
      res.resume()
      reject(new Error(`Docker a répondu ${res.statusCode} sur ${path.split('?')[0]}`))
    })
    req.on('timeout', () => req.destroy(new Error('Docker ne répond pas')))
    req.on('error', reject)
  })
}

async function readAll(res: http.IncomingMessage): Promise<{ data: Buffer; truncated: boolean }> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of res as AsyncIterable<Buffer>) {
    chunks.push(chunk)
    size += chunk.length
    // Sortir de la boucle ferme aussi la connexion
    if (size > MAX_BYTES) return { data: Buffer.concat(chunks), truncated: true }
  }
  return { data: Buffer.concat(chunks), truncated: false }
}

interface RawContainer {
  Id: string; Names?: string[]; Image: string; State: string; Status: string; Labels?: Record<string, string>
}

/** On ne garde que les champs utiles : les labels et les montages complets n'ont pas à sortir du serveur. */
export async function listContainers(): Promise<Container[]> {
  const { data } = await readAll(await get('/containers/json?all=1'))
  return (JSON.parse(data.toString('utf8')) as RawContainer[])
    .map(c => ({
      id: c.Id,
      name: (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, ''),
      image: c.Image,
      state: c.State,
      status: c.Status,
      project: c.Labels?.['com.docker.compose.project'] ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Sans TTY, Docker mélange stdout et stderr dans des trames :
 * 1 octet de type (1 = stdout, 2 = stderr), 3 octets vides, 4 octets de taille, puis le contenu.
 */
export function demux(data: Buffer): { stream: 'out' | 'err'; chunk: Buffer }[] {
  const frames: { stream: 'out' | 'err'; chunk: Buffer }[] = []
  let i = 0
  while (i + 8 <= data.length) {
    const size = data.readUInt32BE(i + 4)
    frames.push({ stream: data[i] === 2 ? 'err' : 'out', chunk: data.subarray(i + 8, i + 8 + size) })
    i += 8 + size
  }
  return frames
}

/** Une ligne = « 2026-12-28T09:10:11.123456789Z le message ». */
function parseLines(text: string, stream: 'out' | 'err'): LogLine[] {
  const lines: LogLine[] = []
  for (const raw of text.split('\n')) {
    const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) ?(.*?)\r?$/s.exec(raw)
    if (m) lines.push({ time: m[1]!, stream, text: m[2]! })
    else if (raw.trim() && lines.length > 0) lines[lines.length - 1]!.text += ` ${raw.trim()}`
  }
  return lines
}

export interface LogOptions { since: Date; until?: Date; tail: number }

export async function readLogs(containerId: string, o: LogOptions): Promise<{ lines: LogLine[]; truncated: boolean }> {
  const q = new URLSearchParams({
    stdout: '1', stderr: '1', timestamps: '1',
    tail: String(o.tail),
    since: String(Math.floor(o.since.getTime() / 1000)),
    ...(o.until ? { until: String(Math.ceil(o.until.getTime() / 1000)) } : {}),
  })
  const res = await get(`/containers/${encodeURIComponent(containerId)}/logs?${q}`)
  const raw = (res.headers['content-type'] ?? '').includes('raw-stream')
  const { data, truncated } = await readAll(res)

  // On recolle chaque flux avant de découper : une ligne peut être répartie sur plusieurs trames
  const parts = { out: [] as Buffer[], err: [] as Buffer[] }
  if (raw) parts.out.push(data)
  else for (const f of demux(data)) parts[f.stream].push(f.chunk)

  const lines = (['out', 'err'] as const)
    .flatMap(s => parseLines(Buffer.concat(parts[s]).toString('utf8'), s))
    .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
  return { lines, truncated: truncated || lines.length >= o.tail }
}
