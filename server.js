const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const rootDir = __dirname;

function loadDotEnv() {
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) {
    return;
  }

  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const separatorIndex = line.indexOf('=');
    if (separatorIndex === -1) {
      continue;
    }

    const key = line.slice(0, separatorIndex).trim();
    const value = line.slice(separatorIndex + 1).trim();
    if (key && !process.env[key]) {
      process.env[key] = value;
    }
  }
}

loadDotEnv();

const port = Number(process.env.PORT || 3000);
const promisseSecretKey = process.env.PROMISSE_SECRET_KEY || '';

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8'
  });
  response.end(JSON.stringify(payload));
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    let raw = '';

    request.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('Payload muito grande.'));
        request.destroy();
      }
    });

    request.on('end', () => {
      if (!raw) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error('JSON invalido.'));
      }
    });

    request.on('error', reject);
  });
}

function normalizePromisseResponse(payload) {
  if (!payload || typeof payload !== 'object') {
    return payload;
  }

  const normalized = { ...payload };
  const aliases = [
    'pixCode',
    'pix_code',
    'pixCopyPaste',
    'pix_copy_paste',
    'copyPaste',
    'pixCopiaECola',
    'copiaecola',
    'emv',
    'payload',
    'code'
  ];

  for (const key of aliases) {
    if (typeof normalized[key] === 'string' && normalized[key].trim()) {
      normalized.pixCode = normalized[key].trim();
      return normalized;
    }
  }

  for (const [key, value] of Object.entries(normalized)) {
    if (typeof value === 'string' && value.startsWith('000201')) {
      normalized.pixCode = value.trim();
      normalized.pixCodeSource = key;
      return normalized;
    }
  }

  return normalized;
}

function requestPromisseApi(requestPath, method, payload) {
  return new Promise((resolve, reject) => {
    const hasBody = payload && method !== 'GET';
    const requestBody = hasBody ? JSON.stringify(payload) : '';

    const request = https.request(
      `https://api.promisse.com.br${requestPath}`,
      {
        method,
        headers: {
          Authorization: promisseSecretKey,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(requestBody)
        }
      },
      (response) => {
        let raw = '';

        response.on('data', (chunk) => {
          raw += chunk;
        });

        response.on('end', () => {
          let parsed;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch (error) {
            reject(new Error('Resposta invalida da Promisse.'));
            return;
          }

          const normalized = normalizePromisseResponse(parsed);
          if (response.statusCode >= 200 && response.statusCode < 300) {
            resolve(normalized);
            return;
          }

          const message =
            normalized.error ||
            normalized.message ||
            normalized.detail ||
            'A Promisse recusou a transacao.';
          reject(new Error(message));
        });
      }
    );

    request.on('error', () => {
      reject(new Error('Falha ao conectar com a API da Promisse.'));
    });

    if (hasBody) {
      request.write(requestBody);
    }
    request.end();
  });
}

function createPromisseTransaction(data) {
  return requestPromisseApi('/transactions', 'POST', {
    amount: data.amount
  });
}

function getPromisseTransaction(transactionId) {
  return requestPromisseApi(`/transactions/${encodeURIComponent(transactionId)}`, 'GET');
}

function serveStaticFile(request, response) {
  const requestUrl = new URL(request.url, `http://${request.headers.host}`);
  const safePath = decodeURIComponent(requestUrl.pathname === '/' ? '/index.html' : requestUrl.pathname);
  const resolvedPath = path.normalize(path.join(rootDir, safePath));

  if (!resolvedPath.startsWith(rootDir)) {
    sendJson(response, 403, { error: 'Acesso negado.' });
    return;
  }

  fs.stat(resolvedPath, (statError, stats) => {
    if (statError || !stats.isFile()) {
      sendJson(response, 404, { error: 'Arquivo nao encontrado.' });
      return;
    }

    const extension = path.extname(resolvedPath).toLowerCase();
    response.writeHead(200, {
      'Content-Type': contentTypes[extension] || 'application/octet-stream'
    });
    fs.createReadStream(resolvedPath).pipe(response);
  });
}

const server = http.createServer(async (request, response) => {
  if (request.method === 'POST' && request.url === '/api/create-pix') {
    if (!promisseSecretKey) {
      sendJson(response, 500, {
        error: 'PROMISSE_SECRET_KEY nao configurada no servidor.'
      });
      return;
    }

    try {
      const body = await readRequestBody(request);
      const amount = Number(body.amount);

      if (!Number.isFinite(amount) || amount <= 0) {
        sendJson(response, 400, {
          error: 'Valor do pagamento invalido.'
        });
        return;
      }

      const transaction = await createPromisseTransaction({
        amount,
        email: body.email || '',
        plan: body.plan || '',
        platform: body.platform || '',
        product: body.product || ''
      });

      sendJson(response, 200, transaction);
    } catch (error) {
      sendJson(response, 502, {
        error: error.message || 'Nao foi possivel criar o Pix.'
      });
    }
    return;
  }

  if (request.method === 'GET' && request.url.startsWith('/api/transaction-status')) {
    if (!promisseSecretKey) {
      sendJson(response, 500, {
        error: 'PROMISSE_SECRET_KEY nao configurada no servidor.'
      });
      return;
    }

    const requestUrl = new URL(request.url, `http://${request.headers.host}`);
    const transactionId = requestUrl.searchParams.get('id');

    if (!transactionId) {
      sendJson(response, 400, {
        error: 'ID da transacao nao informado.'
      });
      return;
    }

    try {
      const transaction = await getPromisseTransaction(transactionId);
      sendJson(response, 200, transaction);
    } catch (error) {
      sendJson(response, 502, {
        error: error.message || 'Nao foi possivel consultar a transacao.'
      });
    }
    return;
  }

  if (request.method === 'GET' && request.url === '/api/health') {
    sendJson(response, 200, {
      ok: true,
      gatewayConfigured: Boolean(promisseSecretKey)
    });
    return;
  }

  serveStaticFile(request, response);
});

server.listen(port, () => {
  console.log(`Servidor rodando em http://localhost:${port}`);
  if (promisseSecretKey) {
    console.log('PROMISSE_SECRET_KEY carregada com sucesso.');
  } else {
    console.log('Configure PROMISSE_SECRET_KEY antes de usar o checkout.');
  }
});
