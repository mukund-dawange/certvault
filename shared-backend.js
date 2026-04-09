/**
 * SkillCert — Shared Backend
 * Per-user data isolation: each logged-in user sees only their own data.
 * localStorage = metadata only (fast, small)
 * IndexedDB    = certificate files / photos / videos (large binary data)
 */

/* ══ USER SESSION & ISOLATION ══
   Every data key is namespaced with the logged-in user's email.
   Users can only see their own data unless they share login credentials. */
const USERS_KEY     = 'certvault_users';
const SESSION_KEY   = 'certvault_auth_session';

function getUsers(){ try{ return JSON.parse(localStorage.getItem(USERS_KEY)||'[]'); }catch(e){ return []; } }
function saveUsers(u){ localStorage.setItem(USERS_KEY, JSON.stringify(u)); }

function dbGetSession(){ try{ return JSON.parse(localStorage.getItem(SESSION_KEY)||'null'); }catch(e){ return null; } }
function dbSetSession(email){
  const user = getUsers().find(u=>u.email===email) || {email};
  localStorage.setItem(SESSION_KEY, JSON.stringify({loggedIn:true, email, ts:Date.now()}));
}
function dbClearSession(){ localStorage.removeItem(SESSION_KEY); }
function dbIsLoggedIn(){
  const s = dbGetSession();
  if(!s||!s.loggedIn) return false;
  if(Date.now()-s.ts > 8*60*60*1000){ dbClearSession(); return false; }
  return true;
}
function dbGetCurrentUser(){
  const s = dbGetSession();
  if(!s||!s.email) return null;
  return getUsers().find(u=>u.email===s.email)||null;
}
function dbGetCurrentEmail(){
  const s = dbGetSession();
  return s ? s.email : null;
}

/* Namespace key with current user email so data is isolated per user */
function nsKey(key){
  const email = dbGetCurrentEmail();
  return email ? key + '__' + email.replace(/[^a-z0-9]/gi,'_') : key;
}

/* ── KEYS ── */
const DB_KEY_CERTS    = 'certvault_certs';
const DB_KEY_COS      = 'certvault_companies';
const DB_KEY_ACTS     = 'certvault_activity';
const DB_KEY_NX_CERT  = 'certvault_nxCert';
const DB_KEY_NX_CO    = 'certvault_nxCo';
const DB_KEY_SETTINGS = 'certvault_portal_settings';
const DB_KEY_COLLEGES = 'certvault_colleges';
const DB_KEY_NX_COL   = 'certvault_nxCol';
const DB_KEY_PHOTOS   = 'certvault_photos';

/* ══════════════════════════════════════════════════════
   INDEXEDDB — stores all binary data (files, photos)
   DB name: skillcert_files | version: 2
   Stores: 'files', 'photos'
══════════════════════════════════════════════════════ */
const IDB_NAME = 'skillcert_files';
const IDB_VER  = 2;
let _idb = null;
let _idbOpenPromise = null; /* FIX: singleton promise — prevents multiple concurrent open() races */

function idbOpen(){
  /* If already open, resolve immediately */
  if(_idb) return Promise.resolve(_idb);
  /* If an open is already in-flight, return the SAME promise so all callers
     share one connection rather than racing to open multiple connections */
  if(_idbOpenPromise) return _idbOpenPromise;

  _idbOpenPromise = new Promise((resolve, reject)=>{
    const req = indexedDB.open(IDB_NAME, IDB_VER);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if(!db.objectStoreNames.contains('files'))  db.createObjectStore('files',  {keyPath:'id'});
      if(!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', {keyPath:'id'});
    };
    req.onsuccess = e => {
      _idb = e.target.result;
      _idbOpenPromise = null; /* clear so future calls go through fast-path */
      /* Handle unexpected connection close (e.g. browser purging storage) */
      _idb.onclose = () => { _idb = null; };
      _idb.onversionchange = () => { _idb.close(); _idb = null; };
      resolve(_idb);
    };
    req.onerror = e => {
      _idbOpenPromise = null;
      console.error('IDB open error', e);
      reject(e.target.error || new Error('IndexedDB open failed'));
    };
    req.onblocked = () => {
      console.warn('IDB open blocked — another tab may have an old version open');
    };
  });
  return _idbOpenPromise;
}
async function idbPut(store, obj){
  const db = await idbOpen();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(store,'readwrite');
    tx.objectStore(store).put(obj);
    tx.oncomplete = ()=>resolve(true);
    tx.onerror = e=>{ console.error('idbPut error',e); reject(e); };
  });
}
async function idbGet(store, id){
  const db = await idbOpen();
  return new Promise((resolve, reject)=>{
    const req = db.transaction(store,'readonly').objectStore(store).get(id);
    req.onsuccess = e => resolve(e.target.result||null);
    req.onerror   = e => { console.error('idbGet error',e); reject(e); };
  });
}
async function idbDelete(store, id){
  const db = await idbOpen();
  return new Promise((resolve)=>{
    const tx = db.transaction(store,'readwrite');
    tx.objectStore(store).delete(id);
    tx.oncomplete = ()=>resolve(true);
  });
}
async function idbGetAll(store){
  const db = await idbOpen();
  return new Promise((resolve)=>{
    const req = db.transaction(store,'readonly').objectStore(store).getAll();
    req.onsuccess = e => resolve(e.target.result||[]);
    req.onerror   = ()=>resolve([]);
  });
}

/* ── File storage helpers ──
   IDB keys are NOT namespaced by user because student.html and college-portal.html
   access files without being logged in. Only localStorage metadata is user-namespaced. */
function _fileKey(certId){ return 'cert_' + certId; }
function _photoKey(photoId){ return 'photo_' + photoId; }

async function idbSaveFile(certId, dataUrl, name){ return idbPut('files',{id:_fileKey(certId), dataUrl, name}); }
async function idbGetFile(certId){ const r=await idbGet('files',_fileKey(certId)); return r?r.dataUrl:null; }
async function idbDeleteFile(certId){ return idbDelete('files',_fileKey(certId)); }

async function idbSavePhoto(photoId, dataUrl, name, type){ return idbPut('photos',{id:_photoKey(photoId), dataUrl, name, type:type||'photo'}); }
async function idbGetPhoto(photoId){ const r=await idbGet('photos',_photoKey(photoId)); return r?r.dataUrl:null; }
async function idbDeletePhoto(photoId){ return idbDelete('photos',_photoKey(photoId)); }

/* ══ LOCALSTORAGE — namespaced per user ══ */
function lsSave(k,v){
  try{ localStorage.setItem(nsKey(k),JSON.stringify(v)); return true; }
  catch(e){ console.error('lsSave error',k,e); return false; }
}
function lsLoad(k,fb){
  try{ const r=localStorage.getItem(nsKey(k)); return r!==null?JSON.parse(r):fb; }
  catch(e){ return fb; }
}

/* ══ COMPANIES ══ */
function dbGetCompanies(){ return lsLoad(DB_KEY_COS,[]); }
function dbSaveCompanies(c){ lsSave(DB_KEY_COS,c); }
function dbGetNextCoId(){ return lsLoad(DB_KEY_NX_CO,1); }
function dbSetNextCoId(n){ lsSave(DB_KEY_NX_CO,n); }

/* ══ CERTS ══ */
function dbGetCerts(){ return lsLoad(DB_KEY_CERTS,[]); }
function dbSaveCerts(certs){ const meta=certs.map(c=>({...c,dataUrl:undefined})); return lsSave(DB_KEY_CERTS,meta); }
function dbGetNextCertId(){ return lsLoad(DB_KEY_NX_CERT,1); }
function dbSetNextCertId(n){ lsSave(DB_KEY_NX_CERT,n); }
async function dbMarkDownloaded(id){ const c=dbGetCerts(),x=c.find(i=>i.id===id); if(x){x.status='Downloaded';dbSaveCerts(c);} }

/* ══ ACTIVITY ══ */
function dbGetActivity(){ return lsLoad(DB_KEY_ACTS,[]); }
function dbPushActivity(e){ const a=dbGetActivity(); a.unshift(e); if(a.length>50)a.pop(); lsSave(DB_KEY_ACTS,a); }

/* ══ AUTH ══ */
function dbGetAdminPassword(){ return lsLoad('certvault_admin_pwd','admin123'); }
function dbSetAdminPassword(p){ lsSave('certvault_admin_pwd',p); }

/* ══ PORTAL SETTINGS ══ */
function dbGetSettings(){ return lsLoad(DB_KEY_SETTINGS,{}); }
function dbSaveSettings(s){ lsSave(DB_KEY_SETTINGS,s); }

/* ══ COLLEGES ══ */
function dbGetColleges(){ return lsLoad(DB_KEY_COLLEGES,[]); }
function dbSaveColleges(c){ lsSave(DB_KEY_COLLEGES,c); }
function dbGetNextColId(){ return lsLoad(DB_KEY_NX_COL,1); }
function dbSetNextColId(n){ lsSave(DB_KEY_NX_COL,n); }
function dbGetCollegeBySlug(slug){ return dbGetColleges().find(c=>c.slug===slug)||null; }
function dbUpdateCollege(id,patch){ const cols=dbGetColleges(),c=cols.find(x=>x.id===id); if(c){Object.assign(c,patch);dbSaveColleges(cols);} }
function dbDeleteCollege(id){ dbSaveColleges(dbGetColleges().filter(x=>x.id!==id)); }
function dbToggleCollegeActive(id){ const cols=dbGetColleges(),c=cols.find(x=>x.id===id); if(c){c.active=!c.active;dbSaveColleges(cols);} }
function dbRecordCollegeDownload(slug){ const cols=dbGetColleges(),c=cols.find(x=>x.slug===slug); if(c){c.dlCount=(c.dlCount||0)+1;c.lastDl=new Date().toISOString();dbSaveColleges(cols);} }

function slugify(s){ return s.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').substring(0,40); }

function dbCreateCollege(name, coIds, expiresAt){
  return dbCreateCollegeLink(name, [], coIds, expiresAt);
}

/* Create a combined access link for one or more colleges */
function dbCreateCollegeLink(name, collegeIds, coIds, expiresAt){
  const colleges = dbGetColleges();
  let slug = slugify(name); let base = slug; let n = 2;
  while(colleges.find(c => c.slug === slug)) slug = base + '-' + (n++);
  const token = [...Array(32)].map(() => Math.random().toString(36)[2]||'x').join('');
  const id = dbGetNextColId(); dbSetNextColId(id + 1);
  const col = {
    id, name, slug, token,
    coIds,                         /* company IDs this link can access */
    linkedCollegeIds: collegeIds,  /* which registered colleges are bundled into this link */
    active: true,
    expiresAt: expiresAt || null,
    createdAt: new Date().toISOString(),
    dlCount: 0,
    photos: []
  };
  /* Mark the registered colleges as "linked" */
  const allColleges = dbGetColleges();
  collegeIds.forEach(cid => {
    const c = allColleges.find(x => x.id === cid);
    if(c) { c.draftOnly = false; c.linkedLinkId = id; }
  });
  dbSaveColleges(allColleges);

  /* Save this link separately in a links store */
  const links = dbGetLinks();
  links.push(col);
  dbSaveLinks(links);
  return col;
}


/* ══ LINKS STORE — generated access links (separate from college names) ══ */
const DB_KEY_LINKS = 'certvault_links';
const DB_KEY_NX_LINK = 'certvault_nxLink2';

function dbGetLinks(){ return lsLoad(DB_KEY_LINKS, []); }
function dbSaveLinks(l){ lsSave(DB_KEY_LINKS, l); }
function dbGetNextLinkId(){ return lsLoad(DB_KEY_NX_LINK, 1); }
function dbSetNextLinkId(n){ lsSave(DB_KEY_NX_LINK, n); }
function dbGetLinkBySlug(slug){ return dbGetLinks().find(l => l.slug === slug) || null; }
function dbDeleteLink(id){ dbSaveLinks(dbGetLinks().filter(l => l.id !== id)); }
function dbToggleLinkActive(id){
  const links = dbGetLinks(), l = links.find(x => x.id === id);
  if(l){ l.active = !l.active; dbSaveLinks(links); }
}
function dbRecordLinkDownload(slug){
  const links = dbGetLinks(), l = links.find(x => x.slug === slug);
  if(l){ l.dlCount = (l.dlCount||0)+1; l.lastDl = new Date().toISOString(); dbSaveLinks(links); }
}

/* ══ PHOTOS/MEDIA ══ */
function dbGetPhotosMeta(collegeId){ const all=lsLoad(DB_KEY_PHOTOS,{}); return all[String(collegeId)]||[]; }
function dbSavePhotosMeta(collegeId,photos){ const all=lsLoad(DB_KEY_PHOTOS,{}); all[String(collegeId)]=photos; lsSave(DB_KEY_PHOTOS,all); }

async function dbGetPhotos(collegeId){
  const meta=dbGetPhotosMeta(collegeId);
  const result=[];
  for(const m of meta){ const dataUrl=await idbGetPhoto(m.id); result.push({...m,dataUrl}); }
  return result;
}
async function dbAddPhoto(collegeId,name,dataUrl,type){
  const photos=dbGetPhotosMeta(collegeId);
  const id=Date.now()+Math.floor(Math.random()*10000);
  await idbSavePhoto(id,dataUrl,name,type||'photo');
  photos.push({id,name,type:type||'photo',uploadedAt:new Date().toISOString()});
  dbSavePhotosMeta(collegeId,photos);
  return id;
}
async function dbDeletePhoto(collegeId,photoId){
  await idbDeletePhoto(photoId);
  const photos=dbGetPhotosMeta(collegeId).filter(p=>p.id!==photoId);
  dbSavePhotosMeta(collegeId,photos);
}
async function dbAddMedia(collegeId,name,dataUrl,type){ return dbAddPhoto(collegeId,name,dataUrl,type); }
async function dbGetMedia(collegeId,type){ const all=await dbGetPhotos(collegeId); return type?all.filter(m=>m.type===type):all; }

/* ══ COLLEGE VALIDATION ══ */
async function dbValidateCollege(slug, token){
  /* Search all users' link stores for a matching slug+token */
  const allUsers = getUsers();

  for(const user of allUsers){
    const origSession = dbGetSession();
    localStorage.setItem(SESSION_KEY, JSON.stringify({loggedIn:true, email:user.email, ts:Date.now()}));

    /* Check new links store first */
    const link = dbGetLinkBySlug(slug);
    if(link && link.token === token){
      if(!link.active){
        localStorage.setItem(SESSION_KEY, JSON.stringify(origSession));
        return {ok:false, reason:'revoked'};
      }
      if(link.expiresAt && new Date(link.expiresAt) < new Date()){
        localStorage.setItem(SESSION_KEY, JSON.stringify(origSession));
        return {ok:false, reason:'expired'};
      }

      const allCos     = dbGetCompanies();
      const allCerts   = dbGetCerts();
      const allColleges= dbGetColleges();

      /* Which registered colleges are bundled in this link */
      const linkedIds  = link.linkedCollegeIds || [];
      const linkedCols = linkedIds.length
        ? allColleges.filter(c => linkedIds.includes(c.id))
        : allColleges; /* if no specific colleges, show all */

      /* Companies this link grants access to */
      const cos = allCos.filter(c => link.coIds.includes(c.id));

      /* Certs: must belong to one of the allowed companies.
         College scoping rules:
         - Cert with a collegeId: only show if that college is in the linked list
         - Cert with no collegeId (shared): show regardless of college filter
           so admins can upload shared certificates visible to all colleges on the link */
      const certs = allCerts.filter(c => {
        if(!link.coIds.includes(c.co)) return false;
        if(c.collegeId && linkedIds.length && !linkedIds.includes(c.collegeId)) return false;
        return true;
      });

      /* Photos: collect from all linked colleges */
      let photos = [];
      for(const col of (linkedIds.length ? linkedCols : [])){
        const p = await dbGetPhotos(col.id);
        photos = photos.concat(p.map(ph => ({...ph, collegeId: col.id, collegeName: col.name})));
      }

      localStorage.setItem(SESSION_KEY, JSON.stringify(origSession));
      return {
        ok: true,
        college: link,
        cos,
        certs,
        photos,
        linkedColleges: linkedCols,  /* for multi-college tab UI */
        ownerEmail: user.email
      };
    }

    /* Legacy: also check old colleges store for backward compat */
    const col = dbGetCollegeBySlug(slug);
    if(col && col.token === token){
      if(!col.active){ localStorage.setItem(SESSION_KEY, JSON.stringify(origSession)); return {ok:false,reason:'revoked'}; }
      if(col.expiresAt && new Date(col.expiresAt)<new Date()){ localStorage.setItem(SESSION_KEY, JSON.stringify(origSession)); return {ok:false,reason:'expired'}; }
      const allCos   = dbGetCompanies();
      const allCerts = dbGetCerts();
      const cos      = allCos.filter(c=>col.coIds.includes(c.id));
      const certs    = allCerts.filter(c=>{
        if(!col.coIds.includes(c.co)) return false;
        if(c.collegeId && c.collegeId !== col.id) return false;
        return true;
      });
      const photos = await dbGetPhotos(col.id);
      localStorage.setItem(SESSION_KEY, JSON.stringify(origSession));
      return {ok:true, college:col, cos, certs, photos, linkedColleges:[], ownerEmail:user.email};
    }

    localStorage.setItem(SESSION_KEY, JSON.stringify(origSession));
  }

  return {ok:false, reason:'invalid'};
}

/* ══ PROFILE ══ */
function dbGetProfile(){
  const user = dbGetCurrentUser();
  if(!user) return {};
  return {
    name:   user.name  || '',
    email:  user.email || '',
    avatar: user.avatar|| null,
    cover:  user.cover || null,
    role:   user.role  || 'Admin',
    org:    user.org   || ''
  };
}
function dbSaveProfile(patch){
  const users = getUsers();
  const email = dbGetCurrentEmail();
  const u = users.find(x=>x.email===email);
  if(u){ Object.assign(u, patch); saveUsers(users); }
}

/* ══ MISSING ALIASES ══ */
function requireAuth(){ if(!dbIsLoggedIn()){ window.location.href='login.html'; } }
function dbMakeSlug(s){ return slugify(s||''); }
function dbToggleCollege(id){ dbToggleCollegeActive(id); }

/* Legacy compat */
const DB_KEY_COL_LINKS='certvault_college_links';
function dbGetCollegeLinks(){ return lsLoad(DB_KEY_COL_LINKS,[]); }
function dbSaveCollegeLinks(links){ lsSave(DB_KEY_COL_LINKS,links); }
function dbGetNextLinkId(){ return lsLoad('certvault_nxLink',1); }
function dbSetNextLinkId(n){ lsSave('certvault_nxLink',n); }
function dbGetCollegeLinkByToken(t){ return dbGetCollegeLinks().find(l=>l.token===t)||null; }
function dbToggleCollegeLink(id){ const l=dbGetCollegeLinks(),x=l.find(i=>i.id===id); if(x)x.active=!x.active; dbSaveCollegeLinks(l); }
