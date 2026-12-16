'use strict';

// Dedicated Gen2 entry point. This never changes the live commercial switches.
const { onRequest } = require('firebase-functions/v2/https');
const { getApps, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');
const { createPracticeHandler } = require('./commercialPracticeHttp');

if (!getApps().length) initializeApp();
exports.commercialPractice = onRequest(
  { region: 'us-central1', memory: '256MiB', timeoutSeconds: 60, maxInstances: 5, concurrency: 2 },
  createPracticeHandler({
    db: getFirestore(),
    verifyIdToken: (token, revoked) => getAuth().verifyIdToken(token, revoked),
  }),
);
