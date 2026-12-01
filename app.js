// Unsub app page script.
// Kept in its own file (not inside index.html) so the site's security policy can
// block any script that isn't ours.
//
// Login: the server keeps the login in a secure cookie that this script can't read.
// The page just asks the server "who is signed in?" (/api/me).

let liveMessages = [];
let swipeDeck = []; // one card per sender
let currentIndex = 0;
let signedIn = false;
let userEmail = '';

// Every request to our server: JSON, same site, cookie included automatically
function api(path, body) {
    return fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body || {})
    });
}

function updateTicker(t) {
    document.getElementById('app-ticker').innerText = '🤖 Log: ' + t;
}

function switchView(t) {
    document.querySelectorAll('.tab-button').forEach(b => b.classList.remove('active'));
    document.getElementById('view-list-container').classList.add('hidden');
    document.getElementById('view-swipe-container').classList.add('hidden');
    document.getElementById('view-pay-container').classList.add('hidden');
    if (t === 'list') {
        document.getElementById('tab-list').classList.add('active');
        document.getElementById('view-list-container').classList.remove('hidden');
    } else if (t === 'swipe') {
        document.getElementById('tab-swipe').classList.add('active');
        document.getElementById('view-swipe-container').classList.remove('hidden');
    } else {
        document.getElementById('tab-pay').classList.add('active');
        document.getElementById('view-pay-container').classList.remove('hidden');
    }
}

function connectGmail() {
    // Go to Google sign-in in this same tab; Google sends them straight back here, connected.
    updateTicker('Opening Google sign-in...');
    window.location.href = '/auth/gmail';
}

async function loadRealInboxData() {
    try {
        updateTicker('Scanning your recent emails for mailing lists... (this can take a few seconds)');

        const response = await api('/api/connect');
        const data = await response.json();

        // PAYWALL: server says this account hasn't paid yet
        if (response.status === 402 || data.needsPayment) {
            showPaywall();
            return false;
        }
        if (response.status === 503) {
            updateTicker('Could not verify subscription. Please try again shortly.');
            alert(data.message);
            return false;
        }
        if (response.status === 401) {
            alert('Your session expired. Please connect your Gmail again.');
            resetScreen('Session expired. Please reconnect your Gmail.');
            return false;
        }

        if (data.success) {
            setPaidUI(true);
            liveMessages = data.messages || [];

            if (liveMessages.length === 0) {
                updateTicker('✨ Inbox is clean! No mailing-list emails found.');
            } else {
                const senderCount = new Set(liveMessages.map(m => m.email.toLowerCase())).size;
                updateTicker(`Found ${senderCount} mailing-list senders (${liveMessages.length} emails).`);
            }

            buildSwipeDeck();
            currentIndex = 0;
            renderDeck();
            loadHistoryList();
            return true;
        } else {
            updateTicker('Failed to load inbox. Please try again.');
            alert('Failed to load your inbox. Please try again.');
        }
    } catch (err) {
        console.error('Load Error:', err);
        updateTicker('Connection error. Please try again.');
        alert('Failed to load inbox. Please check your connection and try again.');
    }
    return false;
}

// ============================================
// KEPT SENDERS (remembered on this device, per Gmail account)
// ============================================
function keptKey() { return 'unsub_kept_' + (userEmail || '').toLowerCase(); }
function getKept() {
    try { return new Set(JSON.parse(localStorage.getItem(keptKey()) || '[]')); }
    catch (e) { return new Set(); }
}
function saveKept(set) {
    try { localStorage.setItem(keptKey(), JSON.stringify(Array.from(set))); } catch (e) { /* storage blocked */ }
}
function markKept(email, isKept) {
    const kept = getKept();
    const key = email.toLowerCase();
    if (isKept) kept.add(key); else kept.delete(key);
    saveKept(kept);
}
// Take a zapped sender out of the History Clean list right away
function removeHistoryRow(email) {
    document.querySelectorAll('#ui-list .sender-item').forEach(row => {
        if ((row.getAttribute('data-email') || '').toLowerCase() === email.toLowerCase()) row.remove();
    });
}
// Show a sender as kept in the History Clean list (unticked + label)
function showKeptInHistory(email) {
    document.querySelectorAll('#ui-list .sender-item').forEach(row => {
        if ((row.getAttribute('data-email') || '').toLowerCase() !== email.toLowerCase()) return;
        row.classList.remove('selected');
        row.setAttribute('data-kept', 'true');
        const line = row.querySelector('.sender-email');
        if (!line.textContent.startsWith('❤️ Kept')) line.textContent = '❤️ Kept · ' + line.textContent;
        row.parentNode.appendChild(row); // move to the bottom
    });
}

function setListMessage(text) {
    const listEl = document.getElementById('ui-list');
    listEl.textContent = '';
    const div = document.createElement('div');
    div.className = 'loading-text';
    div.textContent = text;
    listEl.appendChild(div);
}

function loadHistoryList() {
    const listEl = document.getElementById('ui-list');
    document.getElementById('master-select-all-header').classList.remove('hidden');
    listEl.textContent = '';

    if (liveMessages.length === 0) {
        setListMessage('✨ Inbox is fully clean! No clutter found.');
        return;
    }

    // One row per sender (zapping a sender clears all of their promos)
    const bySender = new Map();
    liveMessages.forEach((item) => {
        const key = item.email.toLowerCase();
        if (bySender.has(key)) {
            bySender.get(key).count++;
            if (item.oneClick) bySender.get(key).oneClick = true;
        } else {
            bySender.set(key, { item: item, count: 1, oneClick: !!item.oneClick });
        }
    });

    const kept = getKept();
    const rows = Array.from(bySender.values())
        .map(r => ({ ...r, kept: kept.has(r.item.email.toLowerCase()) }))
        .sort((a, b) => a.kept - b.kept); // kept senders go to the bottom

    rows.forEach(({ item, count, oneClick, kept: isKept }) => {
        const div = document.createElement('div');
        div.className = isKept ? 'sender-item' : 'sender-item selected';
        div.setAttribute('data-email', item.email);
        if (isKept) div.setAttribute('data-kept', 'true');
        div.addEventListener('click', () => { div.classList.toggle('selected'); });
        div.innerHTML = `
            <div class="custom-checkbox"></div>
            <div class="sender-details">
                <div class="sender-name"></div>
                <div class="sender-email"></div>
            </div>
            <div class="count-badge"></div>
        `;
        // textContent keeps email text from ever running as code
        div.querySelector('.sender-name').textContent = item.name;
        div.querySelector('.sender-email').textContent = (isKept ? '❤️ Kept · ' : '') + (oneClick ? '✓ Auto-unsubscribe · ' : '') + item.email + ' — "' + item.subject + '"';
        div.querySelector('.count-badge').textContent = count;
        listEl.appendChild(div);
    });
}

function toggleMasterSelectAll(masterRow) {
    const isChecked = masterRow.classList.toggle('selected');
    document.querySelectorAll('#ui-list .sender-item').forEach(row => {
        if (isChecked && row.getAttribute('data-kept') !== 'true') row.classList.add('selected');
        else row.classList.remove('selected');
    });
    updateTicker(isChecked ? 'Selected all senders (except ones you kept).' : 'Cleared selection.');
}

// Group emails so each sender appears once in Daily Swipe (newest email first)
function buildSwipeDeck() {
    const bySender = new Map();
    liveMessages.forEach((item) => {
        const key = item.email.toLowerCase();
        if (bySender.has(key)) {
            const s = bySender.get(key);
            s.count++;
            if (item.oneClick) s.oneClick = true;
        } else {
            bySender.set(key, { ...item, count: 1 });
        }
    });
    const kept = getKept();
    swipeDeck = Array.from(bySender.values()).filter(s => !kept.has(s.email.toLowerCase()));
}

function renderDeck() {
    if (currentIndex >= swipeDeck.length) {
        document.getElementById('sender-name').innerText = "Inbox Zero Reached! 🎉";
        document.getElementById('sender-email').innerText = "All mailing-list senders processed.";
        document.getElementById('sender-subject').innerText = "You're completely caught up.";
        document.getElementById('sender-category').innerText = "Completed";
        document.getElementById('queue-counter').innerText = `0 in queue`;
        return;
    }
    const currentCard = swipeDeck[currentIndex];
    document.getElementById('sender-category').innerText = currentCard.category || 'Promotions';
    document.getElementById('sender-name').innerText = currentCard.name;
    document.getElementById('sender-email').innerText = currentCard.email +
        `\n${currentCard.count} email${currentCard.count === 1 ? '' : 's'} · ` +
        (currentCard.oneClick ? '✓ Auto-unsubscribe available' : 'Clear from inbox only');
    document.getElementById('sender-subject').innerText = `"${currentCard.subject}"`;
    document.getElementById('queue-counter').innerText = `${swipeDeck.length - currentIndex} in queue`;
}

function triggerSwipe(direction) {
    if (currentIndex >= swipeDeck.length) return;

    // Swipe left = Keep: remember it, so History Clean and Select All leave it alone
    if (direction === 'left') {
        const senderToKeep = swipeDeck[currentIndex].email;
        markKept(senderToKeep, true);
        showKeptInHistory(senderToKeep);
        updateTicker(`Kept ${senderToKeep}. It won't be selected in History Clean.`);
    }

    // Swipe right = Zap: actually send this sender to the server
    if (direction === 'right') {
        const senderToZap = swipeDeck[currentIndex].email;
        markKept(senderToZap, false);
        removeHistoryRow(senderToZap);
        api('/api/zap', { senders: [senderToZap] })
            .then(r => r.json()).then(d => {
                if (d.needsPayment) { showPaywall(); return; }
                if (!d.success) { updateTicker('Zap failed. Please try again.'); return; }
                const r = (d.results && d.results[0]) || {};
                if (r.failed) { updateTicker(`Gmail was busy and ${senderToZap} wasn't cleared. You can zap it from History Clean.`); return; }
                if (r.trashed > 0) showTrashLink([senderToZap]);
                updateTicker(r.unsubscribed
                    ? `Unsubscribed from ${senderToZap} and moved ${r.trashed} emails to Trash.`
                    : `${senderToZap} doesn't support automatic unsubscribe. Moved ${r.trashed || 0} emails to Trash.`);
            }).catch(() => updateTicker('Zap error occurred.'));
    }

    const card = document.getElementById('swipe-card');
    card.style.transform = direction === 'right' ? 'translateX(300px) rotate(20deg)' : 'translateX(-300px) rotate(-20deg)';
    setTimeout(() => {
        card.style.transition = 'none';
        card.style.transform = 'translateX(0px) rotate(0deg)';
        currentIndex++;
        renderDeck();
        setTimeout(() => { card.style.transition = '0.3s ease'; }, 50);
    }, 250);
}

async function executeZap() {
    const rows = document.querySelectorAll('#ui-list .sender-item.selected');
    const emails = Array.from(rows).map(r => r.getAttribute('data-email'));
    if (emails.length === 0) {
        alert("Please select at least one sender row to zap!");
        return;
    }

    // Send senders in small batches: faster replies, a progress count, and no size limit
    const BATCH = 20;
    const totals = { count: 0, unsubscribed: 0, trashed: 0 };
    const done = [];
    const failedSenders = [];

    try {
        for (let i = 0; i < emails.length; i += BATCH) {
            const batch = emails.slice(i, i + BATCH);
            updateTicker(`Cleaning senders ${i + 1}–${Math.min(i + BATCH, emails.length)} of ${emails.length}... please keep this page open.`);

            const response = await api('/api/zap', { senders: batch });
            const data = await response.json();

            if (data.needsPayment) { showPaywall(); return; }
            if (response.status === 401) {
                alert('Your session expired. Please connect your Gmail again.');
                resetScreen('Session expired. Please reconnect your Gmail.');
                return;
            }
            if (!data.success) {
                batch.forEach(e => failedSenders.push(e)); // whole batch failed: keep them listed
                continue;
            }

            (data.results || []).forEach(r => {
                if (r.failed) { failedSenders.push(r.sender); return; }
                totals.count++;
                totals.trashed += r.trashed || 0;
                if (r.unsubscribed) totals.unsubscribed++;
                done.push(r.sender);
                markKept(r.sender, false);
                removeHistoryRow(r.sender); // cleared senders leave the list right away
            });
        }
    } catch (e) {
        console.error('Zap Error:', e);
        // Anything not finished stays on the list so it can be zapped again
        emails.forEach(e2 => { if (!done.includes(e2) && !failedSenders.includes(e2)) failedSenders.push(e2); });
    }

    if (totals.trashed > 0) showTrashLink(done);

    const skipped = totals.count - totals.unsubscribed;
    let message = '';
    if (totals.count > 0) {
        message = `🎉 Done! Unsubscribed from ${totals.unsubscribed} of ${totals.count} senders and moved ${totals.trashed} emails to Trash.` +
            (skipped > 0 ? `\n\n${skipped} sender${skipped === 1 ? " doesn't" : "s don't"} support automatic unsubscribe, so their emails were cleared from your inbox only.` : '') +
            `\n\nMost senders stop within 2 days.`;
    }
    if (failedSenders.length > 0) {
        message += (message ? '\n\n' : '') +
            `${failedSenders.length} sender${failedSenders.length === 1 ? " wasn't" : "s weren't"} cleared because Gmail was busy. ` +
            `${failedSenders.length === 1 ? "It's" : "They're"} still ticked in the list. Tap "Zap Selected Senders" again to retry.`;
    }
    alert(message);

    if (document.querySelectorAll('#ui-list .sender-item').length === 0) {
        setListMessage('✨ Done! Selected senders unsubscribed and cleared.');
    }
    updateTicker(failedSenders.length
        ? `Cleared ${totals.count} senders. ${failedSenders.length} still to retry.`
        : `Unsubscribed from ${totals.unsubscribed} of ${totals.count} senders. Moved ${totals.trashed} emails to Trash.`);
}

// ============================================
// PAYWALL
// ============================================

function setPaidUI(paid) {
    document.getElementById('subscribe-button').classList.toggle('hidden', paid);
    document.getElementById('manage-button').classList.toggle('hidden', !paid);
    document.getElementById('access-code-area').classList.toggle('hidden', paid);
    document.getElementById('paywall-status').innerText = paid
        ? `✅ Subscription active for ${userEmail}.`
        : (signedIn
            ? `🔒 Connected as ${userEmail}. Subscribe to unlock cleaning.`
            : 'Step 1: Connect your Gmail on the "Daily Swipe" tab. Step 2: Subscribe here to unlock cleaning.');
}

function showPaywall() {
    hideTrashLink();
    liveMessages = [];
    swipeDeck = [];
    currentIndex = 0;
    document.getElementById('sender-name').innerText = '🔒 Subscription required';
    document.getElementById('sender-email').innerText = 'Subscribe for $1.99/month to start cleaning.';
    document.getElementById('sender-subject').innerText = 'Tap the "Secure Access" tab to subscribe.';
    document.getElementById('queue-counter').innerText = 'Locked';
    document.getElementById('master-select-all-header').classList.add('hidden');
    setListMessage('🔒 Subscribe on the "Secure Access" tab to unlock cleaning.');
    setPaidUI(false);
    updateTicker(`Connected as ${userEmail}. Subscription required to continue.`);
    switchView('pay');
}

// Show the signed-in screens
function showConnected(email) {
    signedIn = true;
    userEmail = email;
    document.getElementById('provider-login-screen').classList.add('hidden');
    document.getElementById('swipe-deck-interface').classList.remove('hidden');
    document.getElementById('signed-in-actions').classList.remove('hidden');
}

async function handlePaymentSubmit() {
    if (!signedIn) {
        alert('First connect your Gmail on the "Daily Swipe" tab, so your subscription is linked to your account. Then come back here to subscribe.');
        switchView('swipe');
        return;
    }
    updateTicker('Opening secure Stripe checkout...');
    try {
        const response = await api('/api/checkout');
        const data = await response.json();
        if (data.alreadyPaid) {
            updateTicker('Subscription already active! Loading inbox...');
            await loadRealInboxData();
            switchView('swipe');
        } else if (data.url) {
            window.location.href = data.url; // same tab, so Stripe brings them right back
        } else {
            if (response.status === 401) resetScreen('Session expired. Please reconnect your Gmail.');
            alert(data.message || 'Could not open checkout. Please try again.');
        }
    } catch (e) {
        alert('Could not open checkout. Please check your connection and try again.');
    }
}

function toggleAccessCode() {
    document.getElementById('access-code-box').classList.toggle('hidden');
    document.getElementById('access-code-input').focus();
}

async function redeemAccessCode() {
    const code = document.getElementById('access-code-input').value.trim();
    if (!code) return;
    if (!signedIn) {
        alert('First connect your Gmail on the "Daily Swipe" tab, then enter your code here.');
        switchView('swipe');
        return;
    }
    try {
        const response = await api('/api/redeem-code', { code });
        const data = await response.json();
        if (data.success) {
            document.getElementById('access-code-input').value = '';
            document.getElementById('access-code-box').classList.add('hidden');
            updateTicker('✅ Access code accepted! Loading your inbox...');
            if (await loadRealInboxData()) switchView('swipe');
        } else {
            if (response.status === 401) resetScreen('Session expired. Please reconnect your Gmail.');
            alert(data.message || 'That code isn\'t valid.');
        }
    } catch (e) {
        alert('Could not check the code. Please try again.');
    }
}

async function openBillingPortal() {
    try {
        const response = await api('/api/billing-portal');
        const data = await response.json();
        if (data.url) window.location.href = data.url;
        else alert(data.message || 'Could not open the billing portal.');
    } catch (e) {
        alert('Could not open the billing portal. Please try again.');
    }
}

// After a zap: a link that opens Gmail already searched to those emails in Trash
function showTrashLink(senders) {
    const list = senders.slice(0, 20);
    const query = 'in:trash from:' + (list.length === 1 ? list[0] : '(' + list.join(' OR ') + ')');
    const link = document.getElementById('trash-link');
    link.href = 'https://mail.google.com/mail/?authuser=' + encodeURIComponent(userEmail) + '#search/' + encodeURIComponent(query);
    link.classList.remove('hidden');
}
function hideTrashLink() {
    document.getElementById('trash-link').classList.add('hidden');
}

// Put the page back to its signed-out state
function resetScreen(message) {
    signedIn = false;
    userEmail = '';
    hideTrashLink();
    liveMessages = [];
    swipeDeck = [];
    currentIndex = 0;

    document.getElementById('provider-login-screen').classList.remove('hidden');
    document.getElementById('swipe-deck-interface').classList.add('hidden');
    document.getElementById('signed-in-actions').classList.add('hidden');
    setListMessage('🔒 Connect your Gmail on the "Daily Swipe" tab to see your mailing-list senders.');
    document.getElementById('master-select-all-header').classList.add('hidden');
    setPaidUI(false);
    updateTicker(message);
    switchView('swipe');
}

// SIGN OUT: the server revokes Unsub's Gmail access and forgets the login
async function signOut() {
    try { await api('/api/disconnect'); } catch (e) { /* still sign out on this screen */ }
    resetScreen('Signed out. Unsub no longer has access to your Gmail.');
}

// DELETE MY DATA: sign out + revoke Gmail access + clear everything saved on this device
async function deleteMyData() {
    const ok = confirm(
        'Delete your Unsub data?\n\n' +
        '• Unsub\'s access to your Gmail is revoked\n' +
        '• Your login is removed from our server\n' +
        '• Senders you chose to keep are cleared from this device\n\n' +
        'This does NOT cancel a paid subscription. To stop billing, use "Manage or Cancel Subscription" first.'
    );
    if (!ok) return;
    try { await api('/api/disconnect'); } catch (e) { /* continue clearing this device */ }
    try {
        Object.keys(localStorage)
            .filter(k => k.startsWith('unsub_'))
            .forEach(k => localStorage.removeItem(k));
    } catch (e) { /* storage blocked */ }
    resetScreen('Your Unsub data was deleted and Gmail access was revoked.');
    alert('Done. Your Unsub data was deleted and Gmail access was revoked. To delete your billing record too, email jenny@jentlestay.com.');
}

// ============================================
// BUTTONS (wired up here instead of onclick="" in the page)
// ============================================
const actions = {
    'switch-view': (el) => switchView(el.dataset.view),
    'connect-gmail': () => connectGmail(),
    'select-all': (el) => toggleMasterSelectAll(el),
    'zap-selected': () => executeZap(),
    'swipe': (el) => triggerSwipe(el.dataset.direction),
    'subscribe': () => handlePaymentSubmit(),
    'toggle-access-code': () => toggleAccessCode(),
    'redeem-code': () => redeemAccessCode(),
    'billing-portal': () => openBillingPortal(),
    'sign-out': () => signOut(),
    'delete-data': () => deleteMyData()
};
document.addEventListener('click', (event) => {
    const el = event.target.closest('[data-action]');
    if (!el || !actions[el.dataset.action]) return;
    event.preventDefault();
    actions[el.dataset.action](el);
});

// ============================================
// PAGE LOAD: ask the server who is signed in
// ============================================
window.addEventListener('DOMContentLoaded', async () => {
    // Clean up logins saved by older versions of the app
    try { localStorage.removeItem('unsub_session'); localStorage.removeItem('unsub_email'); } catch (e) { /* ignore */ }

    const params = new URLSearchParams(window.location.search);
    const checkoutResult = params.get('checkout');
    if (window.location.search) history.replaceState(null, '', '/'); // tidy the address bar

    updateTicker('Checking your connection...');
    let me;
    try {
        const response = await fetch('/api/me', { credentials: 'same-origin' });
        me = await response.json();
    } catch (err) {
        console.error('Session check failed:', err);
        updateTicker('Please connect your Gmail to begin.');
        return;
    }

    if (!me.signedIn) {
        updateTicker(checkoutResult === 'success'
            ? 'Payment received! Please connect your Gmail again to continue.'
            : 'Ready. Connect your Gmail to begin.');
        if (checkoutResult) switchView('swipe');
        return;
    }

    showConnected(me.email);
    switchView('swipe');

    if (checkoutResult === 'success') {
        updateTicker('🎉 Payment received! Unlocking your inbox...');
        // Stripe can take a few seconds to activate a new subscription
        for (let attempt = 0; attempt < 4; attempt++) {
            if (await loadRealInboxData()) { switchView('swipe'); break; }
            if (attempt < 3) await new Promise(r => setTimeout(r, 2500));
        }
    } else {
        updateTicker(checkoutResult === 'cancelled' ? 'Checkout cancelled.' : `Welcome, ${me.email}! Loading inbox...`);
        await loadRealInboxData();
    }
});