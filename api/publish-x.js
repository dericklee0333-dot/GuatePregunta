const admin = require('firebase-admin');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }),
  });
}

const db = admin.firestore();

const X_API_BASE = ['https://', 'api.', 'x.com'].join('');
const X_WEB_BASE = ['https://', 'x.com'].join('');

async function refreshXTokens(currentRefreshToken) {
  const credentials = Buffer.from(
    `${process.env.X_CLIENT_ID}:${process.env.X_CLIENT_SECRET}`
  ).toString('base64');

  const res = await fetch(`${X_API_BASE}/2/oauth2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${credentials}`,
    },
    body: new URLSearchParams({
      refresh_token: currentRefreshToken,
      grant_type: 'refresh_token',
      client_id: process.env.X_CLIENT_ID,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Error renovando token X: ${err}`);
  }

  const data = await res.json();

  await db.collection('config').doc('x_oauth').set({
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    updatedAt: new Date().toISOString(),
  });

  return data.access_token;
}

async function postTweet(text, accessToken) {
  return fetch(`${X_API_BASE}/2/tweets`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ text }),
  });
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  try {
    const { questionId } = req.body;
    if (!questionId) {
      return res.status(400).json({ error: 'Falta el questionId' });
    }

    // 1. Leer la pregunta directamente desde Firestore usando tu estructura real
    const qDoc = await db.collection('questions').doc(questionId).get();
    if (!qDoc.exists) {
      return res.status(404).json({ error: 'Pregunta no encontrada en Firestore' });
    }

    const { content, candidate_handle, category } = qDoc.data();

    // 2. Resolver si va dirigida a un candidato o a "all" (todos los registrados)
    let targetHandles = '';
    if (candidate_handle === 'all') {
      const candSnap = await db.collection('candidates').get();
      const handles = [];
      candSnap.forEach((doc) => {
        const h = doc.data().handle || doc.data().x_handle || doc.id;
        if (h) handles.push(h.startsWith('@') ? h : `@${h}`);
      });
      targetHandles = handles.length > 0 ? handles.join(' ') : 'los candidatos';
    } else {
      targetHandles = candidate_handle.startsWith('@')
        ? candidate_handle
        : `@${candidate_handle}`;
    }

    const tweetText = `🗳️ Pregunta ciudadana (${category}) para ${targetHandles}:\n\n"${content}"\n\n#GuatePregunta`;

    if (tweetText.length > 280) {
      return res.status(400).json({
        error: `El tuit excede los 280 caracteres (${tweetText.length})`,
      });
    }

    // 3. Obtener tokens OAuth 2.0 y publicar
    const tokenDoc = await db.collection('config').doc('x_oauth').get();
    if (!tokenDoc.exists) {
      return res.status(500).json({ error: 'Tokens OAuth no configurados en config/x_oauth' });
    }

    let { accessToken, refreshToken } = tokenDoc.data();

    let xResponse = await postTweet(tweetText, accessToken);

    if (xResponse.status === 401) {
      accessToken = await refreshXTokens(refreshToken);
      xResponse = await postTweet(tweetText, accessToken);
    }

    const xData = await xResponse.json();

    if (!xResponse.ok) {
      return res.status(xResponse.status).json({ error: 'Error al publicar en X', details: xData });
    }

    // 4. Actualizar estado y guardar enlace del tuit en Firestore
    await db.collection('questions').doc(questionId).update({
      status: 'aprobada',
      tweet_id: xData.data.id,
      tweet_url: `${X_WEB_BASE}/GuatePregunta/status/${xData.data.id}`,
      published_at: new Date().toISOString(),
    });

    return res.status(200).json({ success: true, tweetId: xData.data.id });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};
