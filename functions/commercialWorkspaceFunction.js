'use strict';
const { onRequest } = require('firebase-functions/v2/https');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');
const { getApps, initializeApp } = require('firebase-admin/app');
const { createCommercialWorkspaceHandler } = require('./commercialWorkspaceHttp');
if (!getApps().length) initializeApp();
exports.commercialWorkspace = onRequest(
  { region: 'us-central1', memory: '256MiB', timeoutSeconds: 60, maxInstances: 5 },
  createCommercialWorkspaceHandler({
    db: getFirestore(),
    getConfig: () => ({
      enabled: process.env.DEMAC_COMMERCIAL_ENABLED === 'true',
      startDate: process.env.DEMAC_COMMERCIAL_START_DATE,
    }),
    verifyIdToken: (token, revoked) => getAuth().verifyIdToken(token, revoked),
  }),
);
