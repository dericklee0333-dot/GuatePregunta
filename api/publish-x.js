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
    const { questionId, questionText, candidateHandle, category } = req.body;

    const handle = candidateHandle.startsWith('@') ? candidateHandle : `@${candidateHandle}`;
    const tweetText = `🗳️ Pregunta ciudadana (${category}) para ${handle}:\n\n"${questionText}"\n\n#GuatePregunta`;

    if (tweetText.length > 280) {
      return res.status(400).json({
        error: `El tuit excede los 280 caracteres (${tweetText.length})`,
      });
    }

    const tokenDoc = await db.collection('config').doc('x_oauth').get();
    if (!tokenDoc.exists) {
      return res.status(500).json({ error: 'Tokens OAuth no configurados en Firestore' });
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

    if (questionId) {
      await db.collection('questions').doc(questionId).update({
        status: 'published',
        tweetId: xData.data.id,
        tweetUrl: `${X_WEB_BASE}/GuatePregunta/status/${xData.data.id}`,
        publishedAt: new Date().toISOString(),
      });
    }

    return res.status(200).json({ success: true, tweetId: xData.data.id });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};
