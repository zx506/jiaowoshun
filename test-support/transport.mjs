import { once } from 'node:events'
import { request } from 'node:http'
import { duplexPair } from 'node:stream'
import { buffer } from 'node:stream/consumers'

// CI and local development use a real loopback socket. Restricted workspaces can
// still exercise Node's HTTP parser, routing, cookies and SQLite without a port.
export async function testTransport(server, fetchHTTP) {
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    return { origin: 'http://127.0.0.1:' + server.address().port, http: fetchHTTP, close: () => server.close() }
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error
  }

  console.info('本机无法监听端口，使用进程内 HTTP 通道运行服务测试。')
  const origin = 'http://127.0.0.1:19821'
  async function http(url, options = {}) {
    if (new URL(url).origin !== origin) throw new Error('Only local test requests are allowed')
    const [client, socket] = duplexPair()
    socket.remoteAddress = '127.0.0.1'
    server.emit('connection', socket)
    return new Promise((resolve, reject) => {
      const req = request(url, {
        method: options.method, headers: options.headers, createConnection: () => client
      }, async res => {
        try {
          const headers = new Headers()
          for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1])
          resolve(new Response(await buffer(res), { status: res.statusCode, headers }))
        } catch (error) { reject(error) }
      })
      req.on('error', reject)
      req.end(options.body)
    })
  }
  return { origin, http, close: () => server.closeAllConnections() }
}
