/*
 * Shares one checklist between signed-in people through Firestore.
 *
 * Every answer is stored under its own key, so two people changing different
 * answers never overwrite each other. If both edit the same answer, the last
 * save wins. View settings (tab, filter, open sections) stay on each device.
 */
const TourSync = (() => {
  const config = window.TOUR_FIREBASE_CONFIG;
  const SDK = 'https://www.gstatic.com/firebasejs/13.5.1/';
  const BASE_KEY = STORAGE_KEY + '_synced';   // answers last confirmed by the server
  const BACKUP_KEY = STORAGE_KEY + '_before_sharing';
  const MAPS = ['checked', 'prepChecked', 'notes', 'ratings'];
  const GUT = ['pros', 'cons', 'parentsReaction', 'tourDate'];
  const ID = /^[A-Za-z0-9_-]+$/;

  let fb = null, auth = null, docRef = null, unsubscribe = null;
  let base = readBase();      // answers as Firestore last showed them
  let ready = false;          // true once the shared copy has been read
  let serverPending = false;
  let user = null, problem = '', loading = false;
  let flushTimer = null, renderTimer = null, pointerDown = false;

  function readBase() {
    try { return JSON.parse(localStorage.getItem(BASE_KEY)); } catch (e) { return null; }
  }
  function store(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { console.error(e); }
  }

  // Answers <-> flat { "community|section|id": value }. Blanks are left out.
  function flatten(s) {
    const out = {};
    const defaults = createDefaultCommunityState().pricing;
    COMMUNITY_IDS.forEach(cid => {
      const c = s.data[cid];
      MAPS.forEach(m => Object.entries(c[m] || {}).forEach(([id, v]) => {
        if (v) out[`${cid}|${m}|${id}`] = v;
      }));
      Object.entries(c.pricing || {}).forEach(([f, v]) => {
        if (f !== 'included' && f in defaults && v !== defaults[f]) out[`${cid}|pricing|${f}`] = v;
      });
      Object.entries((c.pricing && c.pricing.included) || {}).forEach(([id, v]) => {
        if (v) out[`${cid}|included|${id}`] = true;
      });
      GUT.forEach(f => { if (c.gutCheck[f]) out[`${cid}|gutCheck|${f}`] = c.gutCheck[f]; });
      (c.customQuestions || []).forEach(q => {
        out[`${cid}|custom|${q.id}`] = q.categoryId + '|' + q.text;
      });
    });
    return out;
  }

  function applyFlat(flat) {
    COMMUNITY_IDS.forEach(cid => {
      const fresh = createDefaultCommunityState();
      fresh.openNotes = state.data[cid].openNotes;
      fresh.collapsed = state.data[cid].collapsed;
      state.data[cid] = fresh;
    });
    const categories = SHARED_CATEGORIES.map(c => c.id).concat('specific');
    Object.keys(flat).sort().forEach(key => {
      const [cid, section, id] = key.split('|');
      const v = flat[key];
      if (!COMMUNITY_IDS.includes(cid) || !id || !ID.test(id)) return;
      const c = state.data[cid];
      if (section === 'notes') c.notes[id] = String(v);
      else if (section === 'ratings') c.ratings[id] = Number(v) || 0;
      else if (section === 'checked' || section === 'prepChecked') c[section][id] = !!v;
      else if (section === 'included') c.pricing.included[id] = !!v;
      else if (section === 'pricing' && id !== 'included' && id in c.pricing) c.pricing[id] = String(v);
      else if (section === 'gutCheck' && GUT.includes(id)) c.gutCheck[id] = String(v);
      else if (section === 'custom') {
        const cut = String(v).indexOf('|');
        const categoryId = String(v).slice(0, cut);
        if (categories.includes(categoryId)) {
          c.customQuestions.push({ id, categoryId, text: String(v).slice(cut + 1) });
        }
      }
    });
  }

  // Changes needed to turn `from` into `to`; undefined means "remove".
  function diff(from, to) {
    const out = {};
    Object.keys(to).forEach(k => { if (from[k] !== to[k]) out[k] = to[k]; });
    Object.keys(from).forEach(k => { if (!(k in to)) out[k] = undefined; });
    return out;
  }

  function overlay(flat, changes) {
    const out = { ...flat };
    Object.entries(changes).forEach(([k, v]) => {
      if (v === undefined) delete out[k]; else out[k] = v;
    });
    return out;
  }

  function flush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (!ready) return;
    const current = flatten(state);
    const changes = diff(base, current);
    const keys = Object.keys(changes);
    if (!keys.length) return updateStatus();
    const answers = {};
    keys.forEach(k => { answers[k] = changes[k] === undefined ? fb.deleteField() : changes[k]; });
    base = current;
    serverPending = true;
    updateStatus();
    fb.setDoc(docRef, { answers }, { merge: true }).catch(fail);
  }

  function onSnapshot(snap) {
    // An empty cache says nothing about the shared copy; wait for the server.
    if (snap.metadata.fromCache && (!snap.exists() || !base)) return updateStatus();
    const remote = (snap.exists() && snap.data().answers) || {};
    const local = flatten(state);
    let pending;
    if (base) {
      pending = diff(base, local);
    } else {
      // First time sharing on this device: add answers the shared copy lacks,
      // keep the shared version of the rest, and back up what was here.
      pending = {};
      Object.keys(local).forEach(k => { if (!(k in remote)) pending[k] = local[k]; });
      if (Object.keys(local).length) store(BACKUP_KEY, JSON.stringify(state));
    }
    const merged = overlay(remote, pending);
    const changed = Object.keys(diff(local, merged)).length > 0;
    base = remote;
    ready = true;
    problem = '';
    serverPending = snap.metadata.hasPendingWrites;
    if (!serverPending && !snap.metadata.fromCache) store(BASE_KEY, JSON.stringify(remote));
    if (changed) {
      applyFlat(merged);
      store(STORAGE_KEY, JSON.stringify(state));
      refreshScreen();
    }
    if (Object.keys(pending).length) scheduleFlush();
    updateStatus();
  }

  function fail(err) {
    console.error('Sharing problem:', err);
    if (err && err.code === 'permission-denied') {
      stop();
      base = readBase();
      problem = `${(user && user.email) || 'This account'} does not have access to the shared checklist.`;
    } else {
      problem = 'Could not reach the shared checklist. Your answers are saved on this device.';
    }
    updateStatus();
  }

  function stop() {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    ready = false;
    serverPending = false;
  }

  function scheduleFlush() {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, 600);
  }

  /* ---- Showing the other person's changes without interrupting typing ---- */

  const TYPING = 'textarea, input:not([type=checkbox]), select';
  function typingField() {
    const el = document.activeElement;
    return el && el.closest('#app-root') && el.matches(TYPING) ? el : null;
  }

  function refreshScreen() {
    const field = typingField();
    if (field && field.getAttribute('oninput')) {
      // Keep the open field current so the next keystroke can't undo their edit.
      const copy = document.createElement('div');
      copy.innerHTML = state.activeTab === 'compare' ? '' : renderCommunityView(state.activeTab);
      const twin = [...copy.querySelectorAll(TYPING)]
        .find(el => el.getAttribute('oninput') === field.getAttribute('oninput'));
      const value = twin ? twin.value : '';
      if (field.value !== value) field.value = value;
    }
    clearTimeout(renderTimer);
    if (field || pointerDown) {
      renderTimer = setTimeout(refreshScreen, 300);
      return;
    }
    const drafts = [...document.querySelectorAll('[id^="custom-q-"]')]
      .map(el => [el.id, el.value, el.checked]);
    render();
    drafts.forEach(([id, value, checked]) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.value = value;
      if (el.type === 'checkbox') el.checked = checked;
    });
  }

  /* ---- Sign-in and status ---- */

  async function load() {
    if (loading || auth) return;
    loading = true;
    try {
      const [app, a, f] = await Promise.all(
        ['app', 'auth', 'firestore'].map(n => import(`${SDK}firebase-${n}.js`)));
      fb = { ...a, ...f };
      const instance = app.initializeApp(config);
      const db = f.initializeFirestore(instance, {
        localCache: f.persistentLocalCache({ tabManager: f.persistentMultipleTabManager() })
      });
      docRef = f.doc(db, 'tours', 'knoxville');
      auth = a.getAuth(instance);
      problem = '';
      a.onAuthStateChanged(auth, u => {
        stop();
        user = u;
        if (u) {
          problem = '';
          unsubscribe = f.onSnapshot(docRef, { includeMetadataChanges: true }, onSnapshot, fail);
        }
        updateStatus();
      });
    } catch (e) {
      console.error(e);
      problem = 'Sharing is unavailable right now. Your answers are saved on this device.';
    }
    loading = false;
    updateStatus();
  }

  async function toggleSignIn() {
    if (!auth) return load();
    if (user) {
      flush();
      problem = '';
      return fb.signOut(auth);
    }
    try {
      problem = '';
      const provider = new fb.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await fb.signInWithPopup(auth, provider);
    } catch (e) {
      if (!['auth/popup-closed-by-user', 'auth/cancelled-popup-request'].includes(e.code)) {
        console.error(e);
        problem = e.code === 'auth/popup-blocked'
          ? 'Your browser blocked the sign-in window. Allow pop-ups for this site and try again.'
          : 'Sign-in did not work. Open this page in Safari or Chrome and try again.';
      }
      updateStatus();
    }
  }

  function updateStatus() {
    if (!config) return;
    const el = document.getElementById('save-indicator');
    const button = document.getElementById('sync-button');
    const note = document.getElementById('sync-message');
    const footer = document.getElementById('save-footer');
    const resetNote = document.getElementById('reset-shared-note');
    const waiting = serverPending || flushTimer !== null;
    let text = 'Saved on this device only', color = 'bg-amber-400';
    if (user && ready && !navigator.onLine) text = 'Offline: will share when back online';
    else if (user && ready && waiting) text = 'Sharing…';
    else if (user && ready && !problem) { text = 'Saved and shared'; color = 'bg-emerald-400'; }
    else if (user && !problem) text = 'Connecting…';
    if (el) {
      el.innerHTML = `<span class="w-2 h-2 rounded-full ${color} inline-block"></span> <span></span>`;
      el.lastElementChild.textContent = text;
    }
    if (button) {
      button.classList.remove('hidden');
      button.classList.add('inline-flex');
      button.textContent = user ? 'Sign out' : 'Sign in to share';
      button.title = user ? `Signed in as ${user.email}` : 'Sign in with Google to use the shared checklist';
    }
    if (note) {
      note.textContent = problem;
      note.classList.toggle('hidden', !problem);
    }
    if (footer) {
      footer.textContent = 'Answers are saved on this device. When you sign in, they are also saved to the private checklist you share.';
    }
    if (resetNote) resetNote.classList.toggle('hidden', !(user || base));
  }

  if (config) {
    document.addEventListener('pointerdown', () => { pointerDown = true; }, true);
    ['pointerup', 'pointercancel'].forEach(t =>
      document.addEventListener(t, () => setTimeout(() => { pointerDown = false; }, 50), true));
    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
    window.addEventListener('pagehide', flush);
    window.addEventListener('online', () => { load(); updateStatus(); });
    window.addEventListener('offline', updateStatus);
    window.addEventListener('DOMContentLoaded', () => { updateStatus(); load(); });
  }

  return {
    toggleSignIn,
    changed() {
      if (!config) return;
      if (ready) scheduleFlush();
      updateStatus();
    }
  };
})();
