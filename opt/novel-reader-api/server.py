#!/usr/bin/env python3
"""novel-reader API server — stores shared edits for all visitors."""

import json
import os
import threading
import hashlib
from flask import Flask, request, jsonify

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 20 * 1024 * 1024  # 允许最大 20MB 封面图片

DATA_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data.json')
_lock = threading.Lock()
ADMIN_TOKEN = hashlib.sha256(b'000000op_reader_salt').hexdigest()


def _load():
    """Load server-side data store. Returns a dict with editData, userWorks, deleted."""
    if not os.path.exists(DATA_FILE):
        return {'editData': {'works': {}}, 'userWorks': [], 'deleted': []}
    try:
        with open(DATA_FILE, 'r', encoding='utf-8') as f:
            return json.load(f)
    except (json.JSONDecodeError, IOError):
        return {'editData': {'works': {}}, 'userWorks': [], 'deleted': []}


def _save(store):
    """Atomically write data store to disk."""
    tmp = DATA_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(store, f, ensure_ascii=False, indent=2)
    os.replace(tmp, DATA_FILE)


def _admin_token():
    """Get admin token from header or JSON body."""
    token = request.headers.get('X-Admin-Token')
    if token:
        return token
    try:
        data = request.get_json(silent=True)
        if data and 'token' in data:
            return data['token']
    except Exception:
        pass
    return None


def _require_admin():
    """Return a 401 response if the request token does not match ADMIN_TOKEN."""
    if _admin_token() != ADMIN_TOKEN:
        return jsonify({'error': 'unauthorized'}), 401
    return None


@app.route('/api/admin', methods=['POST'])
@app.route('/api/admin/check', methods=['POST'])
def admin_check():
    """Validate the admin token. Returns 200 if valid, 401 otherwise."""
    err = _require_admin()
    if err:
        return err
    return jsonify({'status': 'ok'})


@app.route('/api/data', methods=['GET'])
def get_data():
    """Return the full server-side overlay data (editData + userWorks + deleted)."""
    with _lock:
        return jsonify(_load())


@app.route('/api/save', methods=['POST'])
def save_work():
    """Save (create or update) a work in the edit overlay.

    Body: { "work": { ...full work object with id... } }
    """
    auth_err = _require_admin()
    if auth_err:
        return auth_err
    body = request.get_json(force=True, silent=True)
    if not body or 'work' not in body:
        return jsonify({'error': 'missing work'}), 400
    work = body['work']
    wid = work.get('id')
    if not wid:
        return jsonify({'error': 'work missing id'}), 400
    with _lock:
        store = _load()
        store.setdefault('editData', {}).setdefault('works', {})[wid] = work
        # Remove from deleted list if it was previously deleted
        if wid in store.get('deleted', []):
            store['deleted'].remove(wid)
        _save(store)
    return jsonify({'ok': True, 'id': wid})


@app.route('/api/save-user-work', methods=['POST'])
def save_user_work():
    """Save or update a user-created work.

    Body: { "work": { ...full work object with id starting with 'user-'... } }
    """
    auth_err = _require_admin()
    if auth_err:
        return auth_err
    body = request.get_json(force=True, silent=True)
    if not body or 'work' not in body:
        return jsonify({'error': 'missing work'}), 400
    work = body['work']
    wid = work.get('id')
    if not wid:
        return jsonify({'error': 'work missing id'}), 400
    with _lock:
        store = _load()
        user_works = store.setdefault('userWorks', [])
        # Replace if exists, otherwise append
        found = False
        for i, w in enumerate(user_works):
            if w.get('id') == wid:
                user_works[i] = work
                found = True
                break
        if not found:
            user_works.append(work)
        _save(store)
    return jsonify({'ok': True, 'id': wid})


@app.route('/api/delete', methods=['POST'])
def delete_work():
    """Delete a work. For source works, marks as deleted. For user works, removes from list.

    Body: { "id": "xxx", "isUserWork": false }
    """
    auth_err = _require_admin()
    if auth_err:
        return auth_err
    body = request.get_json(force=True, silent=True)
    if not body or 'id' not in body:
        return jsonify({'error': 'missing id'}), 400
    wid = body['id']
    is_user = body.get('isUserWork', False)
    with _lock:
        store = _load()
        if is_user:
            store['userWorks'] = [w for w in store.get('userWorks', []) if w.get('id') != wid]
            # Also remove from editData if present
            store.get('editData', {}).get('works', {}).pop(wid, None)
        else:
            # Source work: mark as deleted + remove from editData
            store.setdefault('deleted', [])
            if wid not in store['deleted']:
                store['deleted'].append(wid)
            store.get('editData', {}).get('works', {}).pop(wid, None)
        _save(store)
    return jsonify({'ok': True, 'id': wid})


@app.route('/api/health', methods=['GET'])
def health():
    return jsonify({'status': 'ok'})


if __name__ == '__main__':
    app.run(host='127.0.0.1', port=8085, debug=False)
