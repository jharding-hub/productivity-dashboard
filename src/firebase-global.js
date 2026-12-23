// Firebase for the app page, from npm instead of Google's CDN.
// docs/plans/vite-bundling.md, Step 4 (option C, compat API only).
//
// legacy.js is a classic script that calls the Firebase COMPAT API through the
// bare global `firebase` (firebase.auth(), firebase.firestore(),
// firebase.firestore.FieldValue, firebase.auth.Auth.Persistence.LOCAL). The
// three gstatic <script> tags used to create that global; this module creates
// the same one. main.jsx imports it FIRST, so window.firebase exists before
// React mounts and before App.jsx adds /legacy.js.
//
// vite.config.js puts Firebase in its own chunk (assets/firebase-<hash>.js),
// so a React-only change does not make phones download Firebase again.
//
// The version is pinned exactly in package.json. kids.html, ops.html and
// panels.html still load Firebase from the CDN and share this page's stored
// sign-in, so their CDN version must equal it: test/firebase-version.test.mjs
// fails if they drift apart.

import firebase from 'firebase/compat/app';
import 'firebase/compat/auth';
import 'firebase/compat/firestore';

window.firebase = firebase;
