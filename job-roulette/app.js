/* ============================================================================
 * Job Roulette — hosted multiplayer client.
 * Talks to the bundled Node server over a small JSON API plus a live
 * Server-Sent Events stream (replaces the original Firestore/Firebase Auth
 * dependency, so the page now runs on any static+dynamic web host).
 * ========================================================================== */
(function () {
    'use strict';

    const SLOT_COUNT = 5;
    const LS_CLIENT_ID = 'jobRoulette:clientId';
    const LS_DISPLAY_NAME = 'jobRoulette:displayName';
    const LS_SOUND = 'jobRoulette:sound';

    // ---------------------------------------------------------------------
    // Local client state
    // ---------------------------------------------------------------------
    let currentRoomCode = null;
    let roomData = null;
    let stream = null;          // EventSource
    let pollTimer = null;       // fallback when EventSource is unavailable
    let isSpinning = false;
    let soundEnabled = loadSoundPref();
    let lastMessageAt = 0;
    let reconnectTimer = null;
    let renamingSlotIndex = null;

    // Wheel animation state
    let currentRotation = 0;
    let lastTickSliceIndex = -1;
    let audioCtx = null;

    const clientId = getOrCreateClientId();

    // ---------------------------------------------------------------------
    // DOM references
    // ---------------------------------------------------------------------
    const $ = (id) => document.getElementById(id);

    const connDot = $('connDot');
    const connStatusText = $('connStatusText');
    const headerRoomControls = $('headerRoomControls');
    const headerRoomCode = $('headerRoomCode');
    const headerCopyCodeBtn = $('headerCopyCodeBtn');
    const headerCopyCodeLabel = $('headerCopyCodeLabel');
    const copyInviteBtn = $('copyInviteBtn');
    const copyInviteLabel = $('copyInviteLabel');
    const nativeShareBtn = $('nativeShareBtn');
    const soundToggleBtn = $('soundToggleBtn');
    const soundOnIcon = $('soundOnIcon');
    const soundOffIcon = $('soundOffIcon');
    const leaveRoomBtn = $('leaveRoomBtn');

    const lobbyView = $('lobbyView');
    const roomView = $('roomView');
    const createRoomForm = $('createRoomForm');
    const createJobInput = $('createJobInput');
    const createRoomSubmitBtn = $('createRoomSubmitBtn');
    const joinRoomForm = $('joinRoomForm');
    const joinCodeInput = $('joinCodeInput');
    const joinRoomSubmitBtn = $('joinRoomSubmitBtn');

    const liveNowBadge = $('liveNowBadge');
    const shareBtn = $('shareBtn');
    const inviteInstructionText = $('inviteInstructionText');
    const bannerCodeInput = $('bannerCodeInput');
    const bannerCopyCodeBtn = $('bannerCopyCodeBtn');
    const bannerCopyCodeLabel = $('bannerCopyCodeLabel');
    const bannerCopyInviteBtn = $('bannerCopyInviteBtn');
    const bannerCopyInviteLabel = $('bannerCopyInviteLabel');

    const displayJobTitle = $('displayJobTitle');
    const roomStatusPill = $('roomStatusPill');
    const oddsDisplay = $('oddsDisplay');
    const remainingSlicesBadge = $('remainingSlicesBadge');
    const progressCounter = $('progressCounter');
    const participantsGrid = $('participantsGrid');
    const activityFeedList = $('activityFeedList');
    const serverInfo = $('serverInfo');

    const gameOverBanner = $('gameOverBanner');
    const winnerNameText = $('winnerNameText');
    const winnerJobText = $('winnerJobText');
    const bannerNewRoundBtn = $('bannerNewRoundBtn');

    const wheelCanvas = $('wheelCanvas');
    const ctx = wheelCanvas.getContext('2d');
    const wheelPointer = $('wheelPointer');
    const wheelHeaderPrompt = $('wheelHeaderPrompt');
    const wheelSubPrompt = $('wheelSubPrompt');
    const centerSpinBtn = $('centerSpinBtn');
    const mainSpinBtn = $('mainSpinBtn');
    const mainSpinBtnText = $('mainSpinBtnText');

    const resultModal = $('resultModal');
    const resultIconBadge = $('resultIconBadge');
    const resultPlayerBadge = $('resultPlayerBadge');
    const resultHeadline = $('resultHeadline');
    const resultMessage = $('resultMessage');
    const closeResultModalBtn = $('closeResultModalBtn');

    const renameModal = $('renameModal');
    const renameForm = $('renameForm');
    const renameInput = $('renameInput');
    const cancelRenameBtn = $('cancelRenameBtn');

    const newRoundModal = $('newRoundModal');
    const openNewRoundModalBtn = $('openNewRoundModalBtn');
    const newRoundForm = $('newRoundForm');
    const newRoundJobInput = $('newRoundJobInput');
    const modalRoomCodeText = $('modalRoomCodeText');
    const cancelNewRoundBtn = $('cancelNewRoundBtn');

    if (serverInfo) serverInfo.textContent = `${location.hostname || 'localhost'} · live`;

    // ---------------------------------------------------------------------
    // Identity & preferences
    // ---------------------------------------------------------------------
    function getOrCreateClientId() {
        let id = null;
        try { id = localStorage.getItem(LS_CLIENT_ID); } catch (e) { id = null; }
        if (id && /^[A-Za-z0-9_-]{8,64}$/.test(id)) return id;

        let fresh = null;
        if (window.crypto && typeof window.crypto.randomUUID === 'function') {
            fresh = crypto.randomUUID().replace(/-/g, '');
        } else if (window.crypto && window.crypto.getRandomValues) {
            const bytes = new Uint8Array(16);
            crypto.getRandomValues(bytes);
            fresh = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
        } else {
            fresh = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
        }
        try { localStorage.setItem(LS_CLIENT_ID, fresh); } catch (e) { /* private mode */ }
        return fresh;
    }

    function displayNameHint() {
        try {
            return (localStorage.getItem(LS_DISPLAY_NAME) || 'Guest').slice(0, 24);
        } catch (e) {
            return 'Guest';
        }
    }

    function rememberDisplayName(name) {
        try { if (name) localStorage.setItem(LS_DISPLAY_NAME, String(name).slice(0, 24)); } catch (e) { /* ignore */ }
    }

    function loadSoundPref() {
        try { return localStorage.getItem(LS_SOUND) !== 'off'; } catch (e) { return true; }
    }

    function saveSoundPref() {
        try { localStorage.setItem(LS_SOUND, soundEnabled ? 'on' : 'off'); } catch (e) { /* ignore */ }
    }

    // ---------------------------------------------------------------------
    // API helpers
    // ---------------------------------------------------------------------
    async function api(path, { method = 'GET', body = null } = {}) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        try {
            const response = await fetch(path, {
                method,
                headers: body ? { 'Content-Type': 'application/json' } : undefined,
                body: body ? JSON.stringify(body) : undefined,
                cache: 'no-store',
                signal: controller.signal
            });
            let payload = {};
            try { payload = await response.json(); } catch (e) { payload = {}; }
            if (!response.ok || payload.ok === false) {
                throw new Error(payload.error || `Request failed (${response.status}).`);
            }
            return payload;
        } catch (err) {
            if (err.name === 'AbortError') throw new Error('The server took too long to respond. Please try again.');
            throw err;
        } finally {
            clearTimeout(timeout);
        }
    }

    async function postAction(action, payload) {
        if (!currentRoomCode) return null;
        const body = Object.assign({ action, clientId }, payload || {});
        const res = await api(`/api/rooms/${currentRoomCode}/actions`, { method: 'POST', body });
        if (res.state) applyState(res.state);
        return res;
    }

    // ---------------------------------------------------------------------
    // Connection status pill
    // ---------------------------------------------------------------------
    function setConnection(mode) {
        if (!connDot || !connStatusText) return;
        if (mode === 'live') {
            connDot.className = 'w-2 h-2 rounded-full bg-emerald-400';
            connDot.classList.remove('animate-pulse');
            connStatusText.textContent = 'Connected • Live sync';
        } else if (mode === 'reconnecting') {
            connDot.className = 'w-2 h-2 rounded-full bg-amber-400 animate-pulse';
            connStatusText.textContent = currentRoomCode ? 'Reconnecting...' : 'Connecting...';
        } else if (mode === 'down') {
            connDot.className = 'w-2 h-2 rounded-full bg-rose-500';
            connDot.classList.remove('animate-pulse');
            connStatusText.textContent = 'Connection interrupted';
        } else {
            connDot.className = 'w-2 h-2 rounded-full bg-slate-500';
            connStatusText.textContent = 'Not connected';
        }
    }

    // ---------------------------------------------------------------------
    // Live stream (Server-Sent Events) with reconnect + polling fallback
    // ---------------------------------------------------------------------
    function openStream() {
        closeStream();
        if (!currentRoomCode) return;
        lastMessageAt = Date.now();

        if (typeof EventSource !== 'function') {
            startPolling();
            return;
        }

        const url = `/api/events?code=${encodeURIComponent(currentRoomCode)}&id=${encodeURIComponent(clientId)}&name=${encodeURIComponent(displayNameHint())}`;
        stream = new EventSource(url);
        streamPolyfillGuard();

        stream.addEventListener('welcome', (event) => {
            lastMessageAt = Date.now();
            setConnection('live');
            try {
                const info = JSON.parse(event.data);
                if (info && info.clientId) { /* handshake ok */ }
            } catch (e) { /* ignore */ }
        });

        stream.addEventListener('state', (event) => {
            lastMessageAt = Date.now();
            setConnection('live');
            try { applyState(JSON.parse(event.data)); } catch (e) { console.error('Bad room payload', e); }
        });

        stream.addEventListener('closed', () => {
            if (currentRoomCode) leaveRoom('This room has been closed by the server.');
        });

        stream.onerror = async () => {
            // EventSource retries on its own (the server sends `retry: 3000`).
            // Confirm the room still exists, otherwise bail back to the lobby.
            setConnection('reconnecting');
            await verifyRoomStillExists();
        };
    }

    function streamPolyfillGuard() {
        // Watchdog: if the stream goes quiet for over a minute, force a reconnect.
        clearInterval(reconnectTimer);
        reconnectTimer = setInterval(() => {
            if (!currentRoomCode) return;
            if (Date.now() - lastMessageAt > 60000) {
                if (stream && stream.readyState !== EventSource.OPEN) {
                    openStream();
                } else if (stream) {
                    stream.close();
                    stream = null;
                    openStream();
                }
            }
        }, 15000);
    }

    async function verifyRoomStillExists() {
        if (!currentRoomCode) return;
        try {
            const res = await api(`/api/rooms/${currentRoomCode}`);
            if (res.state) {
                lastMessageAt = Date.now();
                setConnection('live');
                applyState(res.state);
            }
        } catch (err) {
            if (/not found/i.test(err.message || '')) {
                leaveRoom('This room no longer exists.');
            }
        }
    }

    function startPolling() {
        stopPolling();
        pollTimer = setInterval(async () => {
            if (!currentRoomCode) return;
            try {
                const res = await api(`/api/rooms/${currentRoomCode}`);
                if (res.state) { lastMessageAt = Date.now(); setConnection('live'); applyState(res.state); }
            } catch (err) {
                if (/not found/i.test(err.message || '')) { leaveRoom('This room no longer exists.'); return; }
                setConnection('down');
            }
        }, 2500);
    }

    function stopPolling() {
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    }

    function closeStream() {
        if (stream) {
            try { stream.close(); } catch (e) { /* ignore */ }
            stream = null;
        }
        stopPolling();
        if (reconnectTimer) { clearInterval(reconnectTimer); reconnectTimer = null; }
    }

    function applyState(state) {
        if (!state || !Array.isArray(state.slots)) return;
        roomData = state;
        renderRoomUI();
    }

    // ---------------------------------------------------------------------
    // Utilities & cryptography
    // ---------------------------------------------------------------------
    function getSecureRandomInt(max) {
        const array = new Uint32Array(1);
        if (window.crypto && window.crypto.getRandomValues) {
            window.crypto.getRandomValues(array);
            return array[0] % max;
        }
        return Math.floor(Math.random() * max);
    }

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str == null ? '' : String(str);
        return div.innerHTML;
    }

    function showToast(message, type = 'info') {
        const container = $('toastContainer');
        if (!container) return;
        const toast = document.createElement('div');
        const bgClass = type === 'error'
            ? 'bg-rose-600 text-white border-rose-500'
            : type === 'success'
                ? 'bg-emerald-600 text-white border-emerald-500'
                : 'bg-slate-800 text-slate-100 border-slate-700';

        toast.className = `px-4 py-3 rounded-xl border shadow-xl text-xs sm:text-sm font-semibold transition-all transform translate-y-2 opacity-0 ${bgClass}`;
        toast.textContent = message;
        container.appendChild(toast);

        requestAnimationFrame(() => toast.classList.remove('translate-y-2', 'opacity-0'));
        setTimeout(() => {
            toast.classList.add('opacity-0', 'translate-y-2');
            setTimeout(() => toast.remove(), 300);
        }, 3400);
    }

    function formatTimestamp(isoString) {
        if (!isoString) return '';
        try {
            const date = new Date(isoString);
            if (isNaN(date.getTime())) return '';
            return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        } catch (e) {
            return '';
        }
    }

    // ---------------------------------------------------------------------
    // Web Audio sound effects
    // ---------------------------------------------------------------------
    function initAudio() {
        if (!audioCtx) {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (AudioContextClass) audioCtx = new AudioContextClass();
        }
        if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
    }

    function playTickSound() {
        if (!soundEnabled) return;
        try {
            initAudio();
            if (!audioCtx) return;
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(640, audioCtx.currentTime);
            osc.frequency.exponentialRampToValueAtTime(180, audioCtx.currentTime + 0.035);
            gain.gain.setValueAtTime(0.14, audioCtx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.035);
            osc.connect(gain);
            gain.connect(audioCtx.destination);
            osc.start();
            osc.stop(audioCtx.currentTime + 0.04);
        } catch (e) { /* ignore */ }
    }

    function playSafeSound() {
        if (!soundEnabled) return;
        try {
            initAudio();
            if (!audioCtx) return;
            [523.25, 659.25, 783.99].forEach((freq, i) => {
                const osc = audioCtx.createOscillator();
                const gain = audioCtx.createGain();
                osc.type = 'sine';
                const start = audioCtx.currentTime + i * 0.09;
                osc.frequency.setValueAtTime(freq, start);
                gain.gain.setValueAtTime(0.18, start);
                gain.gain.exponentialRampToValueAtTime(0.001, start + 0.35);
                osc.connect(gain);
                gain.connect(audioCtx.destination);
                osc.start(start);
                osc.stop(start + 0.36);
            });
        } catch (e) { /* ignore */ }
    }

    function playPickedSound() {
        if (!soundEnabled) return;
        try {
            initAudio();
            if (!audioCtx) return;
            const notes = [392.00, 392.00, 415.30, 523.25];
            const times = [0, 0.14, 0.28, 0.44];
            const durations = [0.12, 0.12, 0.14, 0.65];
            notes.forEach((freq, i) => {
                const osc = audioCtx.createOscillator();
                const gain = audioCtx.createGain();
                osc.type = 'sawtooth';
                const start = audioCtx.currentTime + times[i];
                osc.frequency.setValueAtTime(freq, start);
                const filter = audioCtx.createBiquadFilter();
                filter.type = 'lowpass';
                filter.frequency.setValueAtTime(1400, start);
                gain.gain.setValueAtTime(0.18, start);
                gain.gain.exponentialRampToValueAtTime(0.001, start + durations[i]);
                osc.connect(filter);
                filter.connect(gain);
                gain.connect(audioCtx.destination);
                osc.start(start);
                osc.stop(start + durations[i] + 0.02);
            });
        } catch (e) { /* ignore */ }
    }

    // ---------------------------------------------------------------------
    // Room lifecycle
    // ---------------------------------------------------------------------
    async function handleCreateRoom(e) {
        e.preventDefault();
        const jobTitle = (createJobInput.value || '').trim() || 'Coffee Run & Breakroom Cleanup';
        const names = Array.from(document.querySelectorAll('.lobby-name')).map((inp) => inp.value.trim());

        createRoomSubmitBtn.disabled = true;
        createRoomSubmitBtn.textContent = 'Creating Room...';

        try {
            const res = await api('/api/rooms', {
                method: 'POST',
                body: { jobTitle, names, clientId }
            });
            rememberDisplayName(names[0]);
            await enterRoom(res.code, { quiet: true });
            showToast(`Room ${res.code} created! Share the invite link.`, 'success');
        } catch (err) {
            console.error('Error creating room:', err);
            showToast(err.message || 'Could not create room. Please try again.', 'error');
        } finally {
            createRoomSubmitBtn.disabled = false;
            createRoomSubmitBtn.textContent = 'Create Room & Get Invite Link';
        }
    }

    async function handleJoinRoomForm(e) {
        e.preventDefault();
        const code = joinCodeInput.value.trim().toUpperCase();
        if (code.length !== 6) {
            showToast('Please enter a valid 6-character room code.', 'error');
            return;
        }
        joinRoomSubmitBtn.disabled = true;
        joinRoomSubmitBtn.textContent = 'Joining...';
        try {
            await enterRoom(code);
        } finally {
            joinRoomSubmitBtn.disabled = false;
            joinRoomSubmitBtn.textContent = 'Join Live Room';
        }
    }

    async function enterRoom(code, options = {}) {
        code = String(code).toUpperCase();
        try {
            const res = await api(`/api/rooms/${code}`);
            if (!res.state) throw new Error(res.error || 'Could not load that room.');
            currentRoomCode = code;
            applyState(res.state);

            try {
                if (location.protocol.startsWith('http')) {
                    history.replaceState(null, '', `#${code}`);
                }
            } catch (e) { /* sandboxed iframe */ }

            lobbyView.classList.add('hidden');
            roomView.classList.remove('hidden');
            headerRoomControls.classList.remove('hidden');
            headerRoomControls.classList.add('flex');
            headerRoomCode.textContent = code;
            bannerCodeInput.value = code;

            setConnection('reconnecting');
            openStream();
            updateInviteBannerContext();
            requestAnimationFrame(resizeCanvas);
        } catch (err) {
            if (!options.quiet) showToast(err.message || 'Error joining room.', 'error');
            currentRoomCode = null;
            roomData = null;
        }
    }

    function leaveRoom(reason) {
        closeStream();
        const hadRoom = Boolean(currentRoomCode);
        currentRoomCode = null;
        roomData = null;
        isSpinning = false;
        try {
            if (location.protocol.startsWith('http')) {
                history.replaceState(null, '', location.pathname);
            }
        } catch (e) { /* sandboxed iframe */ }

        roomView.classList.add('hidden');
        headerRoomControls.classList.add('hidden');
        headerRoomControls.classList.remove('flex');
        lobbyView.classList.remove('hidden');
        setConnection(reason ? 'down' : 'live');
        if (reason && hadRoom) showToast(reason, 'error');
    }

    // ---------------------------------------------------------------------
    // Mutations
    // ---------------------------------------------------------------------
    async function toggleClaimSlot(slotIndex) {
        if (isSpinning || !roomData || roomData.status === 'finished') return;
        try {
            const res = await postAction('claim', { slotIndex });
            if (res && res.state) {
                const mine = res.state.slots.some((s) => s.claimedBy === clientId && s.status === 'unspun');
                if (mine) {
                    const slot = res.state.slots[slotIndex];
                    if (slot) rememberDisplayName(slot.name);
                }
            }
        } catch (err) {
            showToast(err.message || 'Could not update slot claim.', 'error');
        }
    }

    async function saveSlotRename(slotIndex, newName) {
        const clean = (newName || '').trim();
        if (!clean) return;
        try {
            await postAction('rename', { slotIndex, name: clean });
            rememberDisplayName(clean);
            showToast('Name updated!', 'success');
        } catch (err) {
            showToast(err.message || 'Could not rename slot.', 'error');
        }
    }

    async function executeRemoteSpin() {
        if (isSpinning || !roomData || roomData.status === 'finished') return;

        const mySlot = roomData.slots.find((s) => s.claimedBy === clientId && s.status === 'unspun');
        if (!mySlot) {
            showToast('Claim an available slot on the left before spinning!', 'error');
            return;
        }

        initAudio();
        isSpinning = true;
        const unspunBefore = roomData.slots.filter((s) => s.status === 'unspun').length;
        updateControlsAndPrompts();
        rememberDisplayName(mySlot.name);

        let outcome = null;
        let slotName = mySlot.name;

        try {
            const res = await postAction('spin', {});
            outcome = res.outcome || 'SAFE';
            slotName = res.slotName || slotName;
        } catch (err) {
            isSpinning = false;
            renderRoomUI();
            showToast(err.message || 'Spin could not be completed.', 'error');
            return;
        }

        // Spin the wheel on screen to land on the outcome the server recorded.
        await runWheelAnimation(outcome, unspunBefore);

        isSpinning = false;
        renderRoomUI();

        if (outcome === 'JOB') {
            playPickedSound();
            showOutcomeModal(slotName, true);
        } else {
            playSafeSound();
            showOutcomeModal(slotName, false);
        }
    }

    async function startNewRoundSameRoom(newJobTitle) {
        try {
            await postAction('newRound', { jobTitle: newJobTitle });
            currentRotation = 0;
            showToast('New round started! Claim your slot to spin.', 'success');
        } catch (err) {
            showToast(err.message || 'Failed to start new round.', 'error');
        }
    }

    // ---------------------------------------------------------------------
    // HTML5 canvas wheel
    // ---------------------------------------------------------------------
    function getWheelSlicesForCount(count) {
        if (roomData && roomData.status === 'finished' && !isSpinning) {
            return [{ label: 'JOB ASSIGNED', type: 'picked', color: '#e11d48', textColor: '#ffffff' }];
        }

        const totalSlices = Math.max(1, count);
        const slices = [{ label: 'THE JOB!', type: 'picked', color: '#e11d48', textColor: '#ffffff' }];
        const safePalette = ['#10b981', '#059669', '#0d9488', '#0284c7', '#16a34a'];
        for (let i = 1; i < totalSlices; i++) {
            slices.push({
                label: 'SAFE',
                type: 'safe',
                color: safePalette[(i - 1) % safePalette.length],
                textColor: '#ffffff'
            });
        }
        return slices;
    }

    function resizeCanvas() {
        if (!wheelCanvas || !wheelCanvas.parentElement) return;
        const rect = wheelCanvas.parentElement.getBoundingClientRect();
        if (rect.width <= 0) return;
        const dpr = window.devicePixelRatio || 1;
        wheelCanvas.width = rect.width * dpr;
        wheelCanvas.height = rect.height * dpr;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawWheel();
    }

    function drawWheel(forcedSliceCount = null) {
        if (!wheelCanvas || !wheelCanvas.parentElement) return;
        const rect = wheelCanvas.parentElement.getBoundingClientRect();
        const size = rect.width;
        if (size <= 0) return;

        const center = size / 2;
        const radius = center - 8;
        const unspunCount = forcedSliceCount !== null
            ? forcedSliceCount
            : (roomData ? roomData.slots.filter((s) => s.status === 'unspun').length : SLOT_COUNT);

        const slices = getWheelSlicesForCount(unspunCount);
        const numSlices = slices.length;
        const arc = (2 * Math.PI) / numSlices;

        ctx.clearRect(0, 0, size, size);

        // Outer bezel ring
        ctx.save();
        ctx.beginPath();
        ctx.arc(center, center, radius + 5, 0, 2 * Math.PI);
        ctx.fillStyle = '#1e293b';
        ctx.fill();
        ctx.restore();

        for (let i = 0; i < numSlices; i++) {
            const startAngle = currentRotation + i * arc;
            const endAngle = startAngle + arc;
            const slice = slices[i];

            ctx.save();
            ctx.beginPath();
            ctx.moveTo(center, center);
            ctx.arc(center, center, radius, startAngle, endAngle);
            ctx.closePath();
            ctx.fillStyle = slice.color;
            ctx.fill();

            if (numSlices > 1) {
                ctx.lineWidth = 3;
                ctx.strokeStyle = '#090d16';
                ctx.stroke();
            }

            ctx.translate(center, center);
            ctx.rotate(startAngle + arc / 2);
            ctx.textAlign = 'right';
            ctx.fillStyle = slice.textColor;

            const fontSize = numSlices === 1 ? 21 : (numSlices <= 3 ? 20 : 17);
            ctx.font = `800 ${fontSize}px "Plus Jakarta Sans", sans-serif`;

            if (numSlices === 1) {
                ctx.textAlign = 'center';
                ctx.fillText(slice.label, 0, -radius * 0.38);
            } else {
                ctx.fillText(slice.label, radius * 0.78, 6);
            }

            ctx.beginPath();
            ctx.arc(radius - 13, 0, 3.5, 0, 2 * Math.PI);
            ctx.fillStyle = 'rgba(255, 255, 255, 0.75)';
            ctx.fill();

            ctx.restore();
        }

        // Inner hub shadow ring
        ctx.save();
        ctx.beginPath();
        ctx.arc(center, center, radius * 0.28, 0, 2 * Math.PI);
        ctx.fillStyle = 'rgba(9, 13, 22, 0.25)';
        ctx.fill();
        ctx.restore();
    }

    function getSliceIndexUnderPointer(rotation, numSlices) {
        const arc = (2 * Math.PI) / numSlices;
        const pointerAngle = ((1.5 * Math.PI - (rotation % (2 * Math.PI))) + 2 * Math.PI) % (2 * Math.PI);
        return Math.floor(pointerAngle / arc) % numSlices;
    }

    function runWheelAnimation(outcome, sliceCount) {
        return new Promise((resolve) => {
            const slices = getWheelSlicesForCount(sliceCount);
            const numSlices = slices.length;
            const arc = (2 * Math.PI) / numSlices;

            // Slice 0 is 'THE JOB'; slices 1..n-1 are 'SAFE'.
            let targetSliceIndex = 0;
            if (outcome === 'JOB' || numSlices === 1) {
                targetSliceIndex = 0;
            } else {
                targetSliceIndex = 1 + getSecureRandomInt(numSlices - 1);
            }

            const padding = arc * 0.18;
            const randomOffset = padding + Math.random() * (arc - 2 * padding);
            const desiredSliceAngle = targetSliceIndex * arc + randomOffset;

            let targetMod = (1.5 * Math.PI - desiredSliceAngle) % (2 * Math.PI);
            if (targetMod < 0) targetMod += 2 * Math.PI;

            const currentMod = ((currentRotation % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
            let deltaAngle = targetMod - currentMod;
            if (deltaAngle <= 0) deltaAngle += 2 * Math.PI;

            const extraSpins = (6 + getSecureRandomInt(3)) * 2 * Math.PI;
            const totalDelta = extraSpins + deltaAngle;

            const startRot = currentRotation;
            const duration = 4300;
            const startTime = performance.now();

            lastTickSliceIndex = getSliceIndexUnderPointer(currentRotation, numSlices);

            function step(now) {
                const elapsed = now - startTime;
                const progress = Math.min(elapsed / duration, 1);
                const easeOut = 1 - Math.pow(1 - progress, 5);

                currentRotation = startRot + totalDelta * easeOut;
                drawWheel(sliceCount);

                const currentSlice = getSliceIndexUnderPointer(currentRotation, numSlices);
                if (currentSlice !== lastTickSliceIndex) {
                    lastTickSliceIndex = currentSlice;
                    playTickSound();
                    wheelPointer.classList.remove('ticker-tick');
                    void wheelPointer.offsetWidth;
                    wheelPointer.classList.add('ticker-tick');
                }

                if (progress < 1 && !document.hidden) {
                    requestAnimationFrame(step);
                } else if (progress < 1) {
                    setTimeout(() => requestAnimationFrame(step), 250);
                } else {
                    resolve();
                }
            }

            requestAnimationFrame(step);
        });
    }

    // ---------------------------------------------------------------------
    // Rendering
    // ---------------------------------------------------------------------
    function renderRoomUI() {
        if (!roomData) return;

        displayJobTitle.textContent = roomData.jobTitle;

        const isFinished = roomData.status === 'finished';
        const unspunCount = roomData.slots.filter((s) => s.status === 'unspun').length;
        const spunCount = roomData.slots.filter((s) => s.status === 'safe' || s.status === 'picked').length;

        progressCounter.textContent = `${spunCount} of ${roomData.slots.length} spun`;
        renderOnlineBadge();

        if (isFinished) {
            roomStatusPill.className = 'px-2.5 py-1 rounded-full text-xs font-extrabold bg-rose-500/20 text-rose-300 border border-rose-500/30';
            roomStatusPill.textContent = 'Finished — Job Assigned';

            oddsDisplay.innerHTML = `Game Over <span class="text-xs font-semibold text-rose-400">(Job Taken)</span>`;
            remainingSlicesBadge.textContent = 'END';
            remainingSlicesBadge.className = 'w-12 h-12 rounded-xl bg-slate-800 text-slate-300 font-extrabold text-xs flex items-center justify-center border border-slate-700';

            const winner = roomData.slots[roomData.winnerSlotIndex];
            winnerNameText.textContent = winner ? winner.name : 'Someone';
            winnerJobText.textContent = roomData.jobTitle;
            gameOverBanner.classList.remove('hidden');
        } else {
            roomStatusPill.className = 'px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/25';
            roomStatusPill.textContent = `Round #${roomData.roundNumber || 1} • Active`;

            const pct = ((1 / Math.max(1, unspunCount)) * 100).toFixed(1).replace(/\.0$/, '');
            oddsDisplay.innerHTML = `1 in ${unspunCount} <span class="text-xs font-semibold text-slate-400">(${pct}%)</span>`;
            remainingSlicesBadge.textContent = `1/${unspunCount}`;
            remainingSlicesBadge.className = 'w-12 h-12 rounded-xl bg-rose-500/15 text-rose-400 font-extrabold text-sm flex items-center justify-center border border-rose-500/30';

            gameOverBanner.classList.add('hidden');
        }

        renderParticipantSlots();
        renderActivityLog();
        updateControlsAndPrompts();
        updateInviteBannerContext();

        if (!isSpinning) drawWheel();
    }

    function renderOnlineBadge() {
        const devices = Array.isArray(roomData.devices) ? roomData.devices : [];
        const online = Math.max(1, devices.length);
        liveNowBadge.classList.remove('hidden');
        liveNowBadge.textContent = `${online} online now`;
    }

    function renderParticipantSlots() {
        participantsGrid.innerHTML = '';
        const isFinished = roomData.status === 'finished';

        roomData.slots.forEach((slot) => {
            const isMine = slot.claimedBy === clientId;
            const isClaimedByOther = Boolean(slot.claimedBy) && !isMine;
            const isUnspun = slot.status === 'unspun';

            const card = document.createElement('div');
            let cardStyle = 'p-3.5 sm:p-4 rounded-2xl border transition flex items-center justify-between gap-3 ';

            if (slot.status === 'picked') cardStyle += 'bg-rose-950/50 border-rose-500/50 shadow-lg shadow-rose-950/30';
            else if (slot.status === 'safe') cardStyle += 'bg-emerald-950/30 border-emerald-500/30 opacity-90';
            else if (slot.status === 'skipped') cardStyle += 'bg-slate-900/50 border-slate-800/80 opacity-65';
            else if (isMine) cardStyle += 'bg-indigo-950/50 border-indigo-500 ring-2 ring-indigo-500/25 shadow-md';
            else if (isClaimedByOther) cardStyle += 'bg-slate-900/90 border-slate-800';
            else cardStyle += 'bg-slate-900/90 border-slate-800 hover:border-slate-700';
            card.className = cardStyle;

            const badgeBg = slot.status === 'picked'
                ? 'bg-rose-600 text-white'
                : slot.status === 'safe'
                    ? 'bg-emerald-600 text-white'
                    : isMine
                        ? 'bg-indigo-600 text-white'
                        : 'bg-slate-800 text-slate-300';

            let subText = 'Available to claim';
            if (slot.status === 'picked') subText = 'Landed on THE JOB!';
            else if (slot.status === 'safe') subText = 'Spun & safe';
            else if (slot.status === 'skipped') subText = 'Off the hook';
            else if (isMine) subText = 'Claimed by you — ready to spin!';
            else if (isClaimedByOther) subText = 'Claimed by another device';

            const leftDiv = document.createElement('div');
            leftDiv.className = 'flex items-center gap-3 min-w-0';
            leftDiv.innerHTML = `
                <div class="w-10 h-10 rounded-xl ${badgeBg} font-extrabold text-sm flex items-center justify-center shrink-0">
                    ${slot.index + 1}
                </div>
                <div class="min-w-0">
                    <div class="flex items-center gap-1.5">
                        <span class="font-bold text-white text-sm sm:text-base truncate">${escapeHtml(slot.name)}</span>
                        ${isUnspun && !isClaimedByOther && roomData.status === 'active' ? `
                            <button type="button" data-rename="${slot.index}" class="rename-trigger p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition" title="Edit Name">
                                <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                                    <path stroke-linecap="round" stroke-linejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"></path>
                                </svg>
                            </button>
                        ` : ''}
                    </div>
                    <div class="text-xs text-slate-400 truncate">${subText}</div>
                </div>
            `;
            card.appendChild(leftDiv);

            const rightDiv = document.createElement('div');
            rightDiv.className = 'shrink-0';

            if (slot.status === 'picked') {
                rightDiv.innerHTML = `<span class="px-2.5 py-1 rounded-full text-xs font-extrabold bg-rose-600 text-white">🎯 THE JOB</span>`;
            } else if (slot.status === 'safe') {
                rightDiv.innerHTML = `<span class="px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">✓ SAFE</span>`;
            } else if (slot.status === 'skipped') {
                rightDiv.innerHTML = `<span class="px-2.5 py-1 rounded-full text-xs font-semibold bg-slate-800 text-slate-400">Off the Hook</span>`;
            } else if (isMine) {
                const releaseBtn = document.createElement('button');
                releaseBtn.type = 'button';
                releaseBtn.disabled = isSpinning;
                releaseBtn.className = 'px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold transition shadow-sm';
                releaseBtn.textContent = 'Your Slot ✓';
                releaseBtn.title = 'Click to release slot';
                releaseBtn.addEventListener('click', () => toggleClaimSlot(slot.index));
                rightDiv.appendChild(releaseBtn);
            } else if (isClaimedByOther) {
                rightDiv.innerHTML = `<span class="px-2.5 py-1 rounded-full text-xs font-semibold bg-slate-800 text-slate-400 border border-slate-700">In Use</span>`;
            } else {
                const claimBtn = document.createElement('button');
                claimBtn.type = 'button';
                claimBtn.disabled = isSpinning || isFinished;
                claimBtn.className = 'px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-indigo-600 text-slate-200 hover:text-white text-xs font-bold border border-slate-700 hover:border-indigo-500 transition';
                claimBtn.textContent = 'Claim Slot';
                claimBtn.addEventListener('click', () => toggleClaimSlot(slot.index));
                rightDiv.appendChild(claimBtn);
            }
            card.appendChild(rightDiv);
            participantsGrid.appendChild(card);
        });

        participantsGrid.querySelectorAll('[data-rename]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const idx = Number(btn.getAttribute('data-rename'));
                const slot = roomData.slots[idx];
                openRenameModal(idx, slot ? slot.name : '');
            });
        });
    }

    function renderActivityLog() {
        const logs = roomData.logs || [];
        if (logs.length === 0) {
            activityFeedList.innerHTML = `<div class="text-slate-500 italic py-2">No activity yet.</div>`;
            return;
        }
        const reversed = [...logs].reverse();
        activityFeedList.innerHTML = reversed.map((entry) => `
            <div class="flex items-start justify-between gap-2 py-1.5 border-b border-slate-800/60 last:border-none">
                <span class="text-slate-300 leading-snug">${escapeHtml(entry.text)}</span>
                <span class="text-[10px] font-mono text-slate-500 shrink-0">${formatTimestamp(entry.time)}</span>
            </div>
        `).join('');
    }

    function updateControlsAndPrompts() {
        if (!roomData) return;

        const isFinished = roomData.status === 'finished';
        const myActiveSlot = roomData.slots.find((s) => s.claimedBy === clientId && s.status === 'unspun');
        const unspunCount = roomData.slots.filter((s) => s.status === 'unspun').length;

        if (isFinished) {
            const winner = roomData.slots[roomData.winnerSlotIndex];
            wheelHeaderPrompt.textContent = `${winner ? winner.name : 'Winner'} landed on THE JOB!`;
            wheelSubPrompt.textContent = 'Round complete. All results are preserved on the server.';
            centerSpinBtn.disabled = true;
            mainSpinBtn.disabled = true;
            mainSpinBtnText.textContent = 'Round Finished';
        } else if (isSpinning) {
            wheelHeaderPrompt.textContent = `Spinning for ${myActiveSlot ? myActiveSlot.name : 'you'}...`;
            wheelSubPrompt.textContent = 'Hold tight! Decelerating to your result...';
            centerSpinBtn.disabled = true;
            mainSpinBtn.disabled = true;
            mainSpinBtnText.textContent = 'Spinning...';
        } else if (myActiveSlot) {
            wheelHeaderPrompt.innerHTML = `Ready to Spin: <span class="text-indigo-400">${escapeHtml(myActiveSlot.name)}</span>`;
            wheelSubPrompt.textContent = `${unspunCount - 1} Safe ${unspunCount - 1 === 1 ? 'slice' : 'slices'} vs. 1 Job slice remaining`;
            centerSpinBtn.disabled = false;
            mainSpinBtn.disabled = false;
            mainSpinBtnText.textContent = `Spin Wheel as ${myActiveSlot.name}`;
        } else {
            wheelHeaderPrompt.textContent = 'Claim an available slot on the left';
            wheelSubPrompt.textContent = 'Tap "Claim Slot" next to your name to unlock the wheel';
            centerSpinBtn.disabled = true;
            mainSpinBtn.disabled = true;
            mainSpinBtnText.textContent = 'Claim Your Slot First';
        }
    }

    function showOutcomeModal(playerName, gotJob) {
        resultPlayerBadge.textContent = `${playerName}'s Result`;

        if (gotJob) {
            resultIconBadge.className = 'w-20 h-20 rounded-2xl mx-auto mb-5 flex items-center justify-center text-4xl shadow-lg bg-rose-500/20 text-rose-400 border border-rose-500/30';
            resultIconBadge.textContent = '🎯';
            resultHeadline.className = 'text-3xl font-extrabold text-rose-400 mb-2';
            resultHeadline.textContent = 'YOU GOT THE JOB!';
            resultMessage.innerHTML = `<strong>${escapeHtml(playerName)}</strong> landed on <strong>${escapeHtml(roomData.jobTitle)}</strong>! The round has ended for all connected devices and everyone else is off the hook.`;
            closeResultModalBtn.className = 'w-full py-3.5 px-6 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-base transition';
            closeResultModalBtn.textContent = 'View Final Summary';
        } else {
            const remaining = roomData ? roomData.slots.filter((s) => s.status === 'unspun').length : 0;
            resultIconBadge.className = 'w-20 h-20 rounded-2xl mx-auto mb-5 flex items-center justify-center text-4xl shadow-lg bg-emerald-500/20 text-emerald-400 border border-emerald-500/30';
            resultIconBadge.textContent = '🛡️';
            resultHeadline.className = 'text-3xl font-extrabold text-emerald-400 mb-2';
            resultHeadline.textContent = "YOU'RE SAFE!";
            resultMessage.innerHTML = `Phew! <strong>${escapeHtml(playerName)}</strong> dodged the job. Your result is saved on the server—<strong>${remaining}</strong> ${remaining === 1 ? 'person remains' : 'people remain'} to spin at their leisure.`;
            closeResultModalBtn.className = 'w-full py-3.5 px-6 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-base transition';
            closeResultModalBtn.textContent = 'Awesome — Done!';
        }

        resultModal.classList.remove('hidden');
        resultModal.classList.add('flex');
    }

    function openRenameModal(slotIdx, currentName) {
        renamingSlotIndex = slotIdx;
        renameInput.value = currentName || '';
        renameModal.classList.remove('hidden');
        renameModal.classList.add('flex');
        renameInput.focus();
        renameInput.select();
    }

    function closeRenameModal() {
        renamingSlotIndex = null;
        renameModal.classList.add('hidden');
        renameModal.classList.remove('flex');
    }

    function openNewRoundModal() {
        if (!roomData || isSpinning) return;
        modalRoomCodeText.textContent = currentRoomCode;
        newRoundJobInput.value = roomData.jobTitle;
        newRoundModal.classList.remove('hidden');
        newRoundModal.classList.add('flex');
    }

    function closeNewRoundModal() {
        newRoundModal.classList.add('hidden');
        newRoundModal.classList.remove('flex');
    }

    // ---------------------------------------------------------------------
    // Invites / sharing
    // ---------------------------------------------------------------------
    function getShareableInviteInfo() {
        const href = location.href || '';
        const cleanBaseUrl = href.split('#')[0].split('?')[0];
        return {
            isSandboxedOrPreview: !location.protocol.startsWith('http') || window.self !== window.top,
            directUrl: cleanBaseUrl ? `${cleanBaseUrl}#${currentRoomCode}` : ''
        };
    }

    function updateInviteBannerContext() {
        if (!currentRoomCode) return;
        const { isSandboxedOrPreview, directUrl } = getShareableInviteInfo();
        shareBtn.classList.toggle('hidden', !isSandboxedOrPreview && !navigator.share);
        if (isSandboxedOrPreview) {
            inviteInstructionText.innerHTML = `Embedded preview detected. Share the code <strong class="font-mono text-indigo-300">${escapeHtml(currentRoomCode)}</strong> directly so teammates can enter it on the home screen.`;
        } else {
            inviteInstructionText.innerHTML = `Share Room Code <strong class="font-mono text-indigo-300">${escapeHtml(currentRoomCode)}</strong>${directUrl ? ' or send the invite link' : ''} so your team can spin remotely.`;
        }
    }

    async function shareInvite() {
        if (!currentRoomCode) return;
        const { directUrl } = getShareableInviteInfo();
        const jobName = roomData && roomData.jobTitle ? roomData.jobTitle : 'Job Roulette';
        const text = `Join my Job Roulette room for “${jobName}”! Open ${directUrl || location.origin} or enter Room Code: ${currentRoomCode}`;
        if (navigator.share) {
            try {
                await navigator.share({ title: 'Job Roulette', text, url: directUrl || location.href });
                return;
            } catch (err) {
                if (err && err.name === 'AbortError') return;
            }
        }
        handleCopyInviteMessage();
    }

    // Multi-tier clipboard copy (execCommand first, async Clipboard API second).
    function copyTextReliably(textToCopy, onSuccess) {
        let copied = false;
        const tempInput = document.createElement('textarea');
        tempInput.value = textToCopy;
        tempInput.setAttribute('readonly', '');
        Object.assign(tempInput.style, {
            position: 'fixed', top: '0', left: '0',
            width: '2em', height: '2em', padding: '0',
            border: 'none', outline: 'none', boxShadow: 'none', background: 'transparent'
        });
        document.body.appendChild(tempInput);
        tempInput.focus();
        tempInput.select();
        tempInput.setSelectionRange(0, tempInput.value.length);
        try {
            copied = document.execCommand('copy');
        } catch (e) {
            copied = false;
        }
        document.body.removeChild(tempInput);

        if (copied) {
            onSuccess();
            return;
        }

        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(textToCopy)
                .then(() => onSuccess())
                .catch(() => {
                    bannerCodeInput.focus();
                    bannerCodeInput.select();
                    showToast(`Press Ctrl+C / Cmd+C to copy Room Code: ${currentRoomCode}`, 'info');
                });
        } else {
            bannerCodeInput.focus();
            bannerCodeInput.select();
            showToast(`Press Ctrl+C / Cmd+C to copy Room Code: ${currentRoomCode}`, 'info');
        }
    }

    function handleCopyRoomCodeOnly() {
        if (!currentRoomCode) return;
        copyTextReliably(currentRoomCode, () => {
            headerCopyCodeLabel.textContent = 'Copied!';
            bannerCopyCodeLabel.textContent = 'Code Copied!';
            showToast(`Room Code “${currentRoomCode}” copied to clipboard!`, 'success');
            setTimeout(() => {
                headerCopyCodeLabel.textContent = 'Copy Code';
                bannerCopyCodeLabel.textContent = 'Copy Code';
            }, 2500);
        });
    }

    function handleCopyInviteMessage() {
        if (!currentRoomCode) return;
        const jobName = roomData && roomData.jobTitle ? roomData.jobTitle : 'Job Roulette';
        const { isSandboxedOrPreview, directUrl } = getShareableInviteInfo();
        const inviteText = isSandboxedOrPreview
            ? `Join my Job Roulette room for “${jobName}”! Open the app and enter Room Code: ${currentRoomCode}`
            : `Join my Job Roulette room for “${jobName}”! Open ${directUrl} or enter Room Code: ${currentRoomCode}`;

        copyTextReliably(inviteText, () => {
            copyInviteLabel.textContent = 'Copied!';
            bannerCopyInviteLabel.textContent = 'Invite Copied!';
            showToast(`Invite ${directUrl ? 'link & ' : ''}code “${currentRoomCode}” copied!`, 'success');
            setTimeout(() => {
                copyInviteLabel.textContent = 'Copy Invite';
                bannerCopyInviteLabel.textContent = 'Copy Invite Message';
            }, 2500);
        });
    }

    // ---------------------------------------------------------------------
    // Boot & event wiring
    // ---------------------------------------------------------------------
    createRoomForm.addEventListener('submit', handleCreateRoom);
    joinRoomForm.addEventListener('submit', handleJoinRoomForm);

    joinCodeInput.addEventListener('input', (e) => {
        e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    });
    bannerCodeInput.addEventListener('click', () => bannerCodeInput.select());

    headerCopyCodeBtn.addEventListener('click', handleCopyRoomCodeOnly);
    bannerCopyCodeBtn.addEventListener('click', handleCopyRoomCodeOnly);
    copyInviteBtn.addEventListener('click', handleCopyInviteMessage);
    bannerCopyInviteBtn.addEventListener('click', handleCopyInviteMessage);
    leaveRoomBtn.addEventListener('click', () => leaveRoom());

    if (shareBtn) shareBtn.addEventListener('click', shareInvite);
    if (nativeShareBtn) {
        nativeShareBtn.classList.remove('hidden');
        nativeShareBtn.addEventListener('click', shareInvite);
    }
    if (typeof navigator.share !== 'function' && nativeShareBtn) nativeShareBtn.classList.add('hidden');

    soundToggleBtn.addEventListener('click', () => {
        soundEnabled = !soundEnabled;
        saveSoundPref();
        if (soundEnabled) {
            initAudio();
            soundOnIcon.classList.remove('hidden');
            soundOffIcon.classList.add('hidden');
        } else {
            soundOnIcon.classList.add('hidden');
            soundOffIcon.classList.remove('hidden');
        }
    });
    if (!soundEnabled) {
        soundOnIcon.classList.add('hidden');
        soundOffIcon.classList.remove('hidden');
    }

    centerSpinBtn.addEventListener('click', executeRemoteSpin);
    mainSpinBtn.addEventListener('click', executeRemoteSpin);

    closeResultModalBtn.addEventListener('click', () => {
        resultModal.classList.add('hidden');
        resultModal.classList.remove('flex');
    });

    cancelRenameBtn.addEventListener('click', closeRenameModal);
    renameForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (renamingSlotIndex !== null) {
            const idx = renamingSlotIndex;
            const val = renameInput.value;
            closeRenameModal();
            await saveSlotRename(idx, val);
        }
    });

    openNewRoundModalBtn.addEventListener('click', openNewRoundModal);
    bannerNewRoundBtn.addEventListener('click', openNewRoundModal);
    cancelNewRoundBtn.addEventListener('click', closeNewRoundModal);
    newRoundForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const job = (newRoundJobInput.value || '').trim() || 'Coffee Run & Breakroom Cleanup';
        closeNewRoundModal();
        await startNewRoundSameRoom(job);
    });

    window.addEventListener('resize', resizeCanvas);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && currentRoomCode) {
            if (!stream || stream.readyState === EventSource.CLOSED) openStream();
            else verifyRoomStillExists();
        }
    });
    window.addEventListener('beforeunload', () => closeStream());

    (async function init() {
        setConnection('reconnecting');
        const params = new URLSearchParams(location.search);
        const fromQuery = (params.get('room') || '').trim();
        const fromHash = (location.hash || '').replace('#', '').trim();
        const autoCode = (fromQuery || fromHash).toUpperCase();

        if (/^[A-Z0-9]{6}$/.test(autoCode)) {
            joinCodeInput.value = autoCode;
            await enterRoom(autoCode);
            return;
        }
        setConnection('live');
    })();
})();
