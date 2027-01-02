// Syketreeni Pro v1.9.1 — näytön hereilläpito ja aloitusnäkymän treenihistoria.
// Aseta Supabase URL ja Publishable key config.js-tiedostoon.
const SUPABASE_URL = window.SYKETREENI_SUPABASE_URL || '';
const SUPABASE_ANON_KEY = window.SYKETREENI_SUPABASE_KEY || '';
let supabaseClient = null;
let currentUser = null;
let completedWorkoutRecord = null;
let workoutSaveState = 'idle';
let workoutStartedAt = null;
let workoutWasSimulation = true;
const LOCAL_PENDING_KEY = 'syketreeniPendingV19';

// Global variables
let userProfile = {
    maxHR: 180,
    restHR: 60,
    fitnessLevel: 'intermediate',
    zoneWidth: 10,
    weight: '',
    age: '',
    sex: ''
};

let workoutConfig = {
    level: 'medium',
    peakCount: 3,
    warmupTime: 5,
    cooldownTime: 5,
    peakDuration: 120,
    restDuration: 90,
    activity: 'bike'
};

let workoutState = {
    isActive: false,
    isPaused: false,
    currentPhase: 'warmup',
    currentPeak: 0,
    elapsedTime: 0,
    currentHR: 70,
    targetLower: 0,
    targetUpper: 0,
    hrData: [],
    timeData: [],
    phaseData: [],
    fullWorkoutPlan: [],
    planTimeData: [],
    fullLowerPlan: [],
    fullUpperPlan: [],
    totalWorkoutTime: 0
};

let hrChart = null;
let resultsChart = null;
let previewChart = null;
let workoutInterval = null;
let hrSimulationInterval = null;
let screenWakeLock = null;
let wakeLockRequestPending = false;
let hrmDevice = null;
let hrmCharacteristic = null;
let usingRealHRM = false;

// Esikatselun kesto (ms)
const PREVIEW_DURATION_MS = 5000;

// Laskee harjoituksen vaiheet viiden sekunnin tarkkuudella niin, että
// suunniteltu kokonaiskesto täsmää valittuun kestoon.
function configureWorkoutTiming(totalMinutes, requestedPeakCount) {
    const totalSeconds = Math.max(300, Math.min(7200, totalMinutes * 60));
    const warmupSeconds = Math.floor((totalSeconds * 0.10) / 5) * 5;
    const cooldownSeconds = warmupSeconds;
    const intervalUnits = Math.round((totalSeconds - warmupSeconds - cooldownSeconds) / 5);

    let peakCount = Math.max(1, Math.min(10, requestedPeakCount || 3));
    // Huipulle ja palautukselle varataan vähintään 30 sekuntia.
    if (peakCount > 1) {
        const maxByMinimum = Math.floor((intervalUnits * 0.75 / 6 + 0.75) / 1.75);
        peakCount = Math.max(1, Math.min(peakCount, maxByMinimum));
    }

    const segments = [];
    for (let i = 0; i < peakCount; i++) {
        segments.push({ type: 'peak', index: i, weight: 1 });
        if (i < peakCount - 1) segments.push({ type: 'rest', index: i, weight: 0.75 });
    }

    const totalWeight = segments.reduce((sum, segment) => sum + segment.weight, 0);
    let assigned = 0;
    segments.forEach(segment => {
        const exact = intervalUnits * segment.weight / totalWeight;
        segment.units = Math.floor(exact);
        segment.remainder = exact - segment.units;
        assigned += segment.units;
    });
    const remainderOrder = [...segments].sort((a, b) => b.remainder - a.remainder);
    for (let i = 0; i < intervalUnits - assigned; i++) remainderOrder[i].units++;

    const peakDurations = Array(peakCount).fill(0);
    const restDurations = Array(Math.max(0, peakCount - 1)).fill(0);
    segments.forEach(segment => {
        if (segment.type === 'peak') peakDurations[segment.index] = segment.units * 5;
        else restDurations[segment.index] = segment.units * 5;
    });

    workoutConfig.peakCount = peakCount;
    workoutConfig.warmupTime = warmupSeconds / 60;
    workoutConfig.cooldownTime = cooldownSeconds / 60;
    workoutConfig.peakDurations = peakDurations;
    workoutConfig.restDurations = restDurations;
    workoutConfig.peakDuration = Math.round(peakDurations.reduce((a, b) => a + b, 0) / peakDurations.length);
    workoutConfig.restDuration = restDurations.length
        ? Math.round(restDurations.reduce((a, b) => a + b, 0) / restDurations.length)
        : 0;
}

// Päivitä harjoituksen kestoasetukset.
function updateDurationsFromTotal() {
    const totalMinutes = parseInt(document.getElementById('workoutDuration')?.value, 10) || 20;
    const peakCountInput = document.getElementById('peakCount');
    const requestedPeakCount = parseInt(peakCountInput?.value, 10) || 3;
    configureWorkoutTiming(totalMinutes, requestedPeakCount);

    if (peakCountInput) peakCountInput.value = workoutConfig.peakCount;
    const warmEl = document.getElementById('warmupTime');
    const coolEl = document.getElementById('cooldownTime');
    const totalEl = document.getElementById('totalWorkoutTime');
    if (warmEl) warmEl.value = workoutConfig.warmupTime;
    if (coolEl) coolEl.value = workoutConfig.cooldownTime;
    if (totalEl) totalEl.value = `${totalMinutes}:00`;
}

// Näytä selkeästi, tuleeko syke oikeasta vyöstä vai simulaatiosta.
function updateHRSourceStatus() {
    const el = document.getElementById('hrSourceStatus');
    if (!el) return;
    if (usingRealHRM && hrmDevice?.gatt?.connected) {
        el.textContent = 'SYKEVYÖ YHDISTETTY';
        el.className = 'text-xs font-semibold mt-2 text-green-400';
    } else {
        el.textContent = 'SIMULAATIOTREENI';
        el.className = 'text-xs font-semibold mt-2 text-amber-300';
    }
}

// Bluetooth HRM connection
async function connectHRM() {
    try {
        const connectBtn = document.getElementById('connectHRMBtn');
        const statusEl = document.getElementById('hrmStatus');
        if (!connectBtn || !statusEl) return;
        
        statusEl.textContent = 'Etsitään sykemittaria...';
        connectBtn.disabled = true;
        
        const device = await navigator.bluetooth.requestDevice({
            filters: [{ services: ['heart_rate'] }],
            optionalServices: ['battery_service']
        });
        
        const server = await device.gatt.connect();
        const service = await server.getPrimaryService('heart_rate');
        const characteristic = await service.getCharacteristic('heart_rate_measurement');
        
        characteristic.addEventListener('characteristicvaluechanged', handleHRValue);
        await characteristic.startNotifications();
        
        hrmDevice = device;
        hrmCharacteristic = characteristic;
        usingRealHRM = true;
        
        statusEl.textContent = '✅ Yhdistetty: ' + device.name;
        updateHRSourceStatus();
        connectBtn.textContent = 'Yhdistetty';
        connectBtn.classList.remove('bg-blue-600', 'hover:bg-blue-700');
        connectBtn.classList.add('bg-green-600');
        
        if (hrSimulationInterval) {
            clearInterval(hrSimulationInterval);
            hrSimulationInterval = null;
        }
        
        device.addEventListener('gattserverdisconnected', onHRMDisconnected);
        
    } catch (error) {
        const connectBtn = document.getElementById('connectHRMBtn');
        const statusEl = document.getElementById('hrmStatus');
        if (statusEl) statusEl.textContent = '❌ Yhdistäminen epäonnistui: ' + error.message;
        if (connectBtn) {
            connectBtn.disabled = false;
            connectBtn.textContent = 'Yhdistä Bluetooth-sykemittari';
            connectBtn.classList.remove('bg-green-600', 'bg-red-600');
            connectBtn.classList.add('bg-blue-600', 'hover:bg-blue-700');
        }
        usingRealHRM = false;
    }
}

// Handle HRM disconnection
function onHRMDisconnected() {
    const statusEl = document.getElementById('hrmStatus');
    const connectBtn = document.getElementById('connectHRMBtn');
    
    if (statusEl) statusEl.textContent = 'Ei yhdistetty - käytössä simulaatio';
    if (connectBtn) {
        connectBtn.textContent = 'Yhdistä Bluetooth-sykemittari';
        connectBtn.classList.remove('bg-green-600');
        connectBtn.classList.add('bg-blue-600', 'hover:bg-blue-700');
        connectBtn.disabled = false;
    }
    
    hrmDevice = null;
    hrmCharacteristic = null;
    usingRealHRM = false;
    updateHRSourceStatus();
    
    if (workoutState.isActive && !workoutState.isPaused && !hrSimulationInterval) {
        startHRSimulation();
    }
}

// Handle incoming HR value from Bluetooth
function handleHRValue(event) {
    const value = event.target.value;
    const flags = value.getUint8(0);
    
    let heartRate;
    if (flags & 0x01) {
        heartRate = value.getUint16(1, true);
    } else {
        heartRate = value.getUint8(1);
    }
    
    workoutState.currentHR = heartRate;
    
    if (workoutState.isActive) {
        const currentHREl = document.getElementById('currentHR');
        if (currentHREl) currentHREl.textContent = heartRate;
        updateArrowIndicator();
    }
}

// Load profile with error handling
function loadProfile() {
    try {
        const saved = localStorage.getItem('hrTrainingProfile');
        if (saved) {
            userProfile = { ...userProfile, ...JSON.parse(saved) };
            const maxHRInput = document.getElementById('maxHR');
            const restHRInput = document.getElementById('restHR');
            const fitnessLevelSelect = document.getElementById('fitnessLevel');
            const zoneWidthInput = document.getElementById('zoneWidth');
            const weightInput = document.getElementById('weight');
            const ageInput = document.getElementById('age');
            const sexInput = document.getElementById('sex');
            
            if (maxHRInput) maxHRInput.value = userProfile.maxHR;
            if (restHRInput) restHRInput.value = userProfile.restHR;
            if (fitnessLevelSelect) fitnessLevelSelect.value = userProfile.fitnessLevel;
            if (zoneWidthInput) zoneWidthInput.value = userProfile.zoneWidth || 10;
            if (weightInput) weightInput.value = userProfile.weight || '';
            if (ageInput) ageInput.value = userProfile.age || '';
            if (sexInput) sexInput.value = userProfile.sex || '';
            
            showWorkoutSetupScreen();
        }
    } catch (e) {
        // Jatketaan vaikka lataus epäonnistuisi
    }
}

// Save profile (tuotu puhtaana takaisin, ei debugia)
function saveProfile() {
    const maxHRInput = document.getElementById('maxHR');
    const restHRInput = document.getElementById('restHR');
    const fitnessLevelSelect = document.getElementById('fitnessLevel');
    const zoneWidthInput = document.getElementById('zoneWidth');
    const weightInput = document.getElementById('weight');
    const ageInput = document.getElementById('age');
    const sexInput = document.getElementById('sex');
    const errorMsg = document.getElementById('profileError');
    
    if (!maxHRInput || !restHRInput || !fitnessLevelSelect || !zoneWidthInput) {
        return;
    }
    
    const maxHR = parseInt(maxHRInput.value);
    const restHR = parseInt(restHRInput.value) || 60;
    const fitnessLevel = fitnessLevelSelect.value;
    const zoneWidth = parseInt(zoneWidthInput.value) || 10;
    const weight = weightInput && weightInput.value !== '' ? parseFloat(weightInput.value) : '';
    const age = ageInput && ageInput.value !== '' ? parseInt(ageInput.value, 10) : '';
    const sex = sexInput ? sexInput.value : '';
    
    if (!maxHR || maxHR < 100 || maxHR > 250) {
        if (errorMsg) {
            errorMsg.textContent = 'Syötä kelvollinen maksimisyke (100-250 bpm)';
            errorMsg.classList.remove('hidden');
        }
        return;
    }
    
    if (weight !== '' && (!Number.isFinite(weight) || weight < 30 || weight > 250)) {
        if (errorMsg) { errorMsg.textContent = 'Tarkista paino (30–250 kg)'; errorMsg.classList.remove('hidden'); }
        return;
    }
    if (age !== '' && (!Number.isInteger(age) || age < 18 || age > 100)) {
        if (errorMsg) { errorMsg.textContent = 'Tarkista ikä (18–100 vuotta)'; errorMsg.classList.remove('hidden'); }
        return;
    }
    if (errorMsg) {
        errorMsg.classList.add('hidden');
    }
    
    userProfile = { maxHR, restHR, fitnessLevel, zoneWidth, weight, age, sex };
    
    try {
        localStorage.setItem('hrTrainingProfile', JSON.stringify(userProfile));
    } catch (e) {
        // Jatketaan vaikka tallennus epäonnistuisi
    }
    
    showWorkoutSetupScreen();
}

// Screen navigation
function showProfileScreen() {
    hideAllScreens();
    document.getElementById('profileScreen').classList.remove('hidden');
}

function showWorkoutSetupScreen() {
    hideAllScreens();
    document.getElementById('workoutSetupScreen').classList.remove('hidden');
    document.getElementById('historyPanel')?.classList.remove('hidden');
    if (currentUser) loadWorkoutHistory();
    selectLevel(workoutConfig.level || 'medium');
    const activityInput = document.getElementById('activityType');
    if (activityInput) activityInput.value = workoutConfig.activity || 'bike';
    updateDurationsFromTotal();
}

function hideAllScreens() {
    document.getElementById('profileScreen').classList.add('hidden');
    document.getElementById('workoutSetupScreen').classList.add('hidden');
    document.getElementById('workoutScreen').classList.add('hidden');
    document.getElementById('resultsScreen').classList.add('hidden');
    document.getElementById('historyPanel')?.classList.add('hidden');
}

// Level selection
function selectLevel(level) {
    workoutConfig.level = level;
    document.querySelectorAll('.level-btn').forEach(btn => {
        btn.classList.remove('bg-green-600', 'bg-yellow-600', 'bg-red-600');
        btn.classList.add('bg-gray-700');
    });
    
    const activeBtn = document.getElementById(level + 'Btn');
    if (activeBtn) {
        activeBtn.classList.remove('bg-gray-700');
        if (level === 'easy') activeBtn.classList.add('bg-green-600');
        if (level === 'medium') activeBtn.classList.add('bg-yellow-600');
        if (level === 'hard') activeBtn.classList.add('bg-red-600');
    }
    
    updateDurationsFromTotal();
}

// Calculate total workout time (käytetään lähinnä näytössä, suunnitelma laskee itse)
function updateTotalWorkoutTime() {
    const totalTimeDisplay = document.getElementById('totalWorkoutTime');
    if (totalTimeDisplay) {
        const totalMinutes = Math.floor(workoutState.totalWorkoutTime / 60);
        const seconds = workoutState.totalWorkoutTime % 60;
        totalTimeDisplay.value = `${totalMinutes}:${seconds.toString().padStart(2, '0')}`;
    }
}

// Calculate target zones
function calculateTargetZone(phase) {
    const maxHR = userProfile.maxHR;
    let lower, upper;
    
    switch(phase) {
        case 'warmup':
            lower = Math.round(maxHR * 0.50);
            upper = Math.round(maxHR * 0.60);
            break;
        case 'peak':
            if (workoutConfig.level === 'easy') {
                lower = Math.round(maxHR * 0.60);
                upper = Math.round(maxHR * 0.70);
            } else if (workoutConfig.level === 'medium') {
                lower = Math.round(maxHR * 0.70);
                upper = Math.round(maxHR * 0.80);
            } else {
                lower = Math.round(maxHR * 0.80);
                upper = Math.round(maxHR * 0.90);
            }
            break;
        case 'rest':
            lower = Math.round(maxHR * 0.50);
            upper = Math.round(maxHR * 0.60);
            break;
        case 'cooldown':
            lower = Math.round(maxHR * 0.40);
            upper = Math.round(maxHR * 0.50);
            break;
        default:
            lower = Math.round(maxHR * 0.50);
            upper = Math.round(maxHR * 0.60);
    }
    
    return { lower, upper };
}

// Generate full workout plan with smooth boundaries
function generateWorkoutPlan() {
    const plan = [];
    const timeLabels = [];
    const lowerPlan = [];
    const upperPlan = [];
    const warmupDuration = workoutConfig.warmupTime * 60;
    const peakDurations = workoutConfig.peakDurations || Array(workoutConfig.peakCount).fill(workoutConfig.peakDuration);
    const restDurations = workoutConfig.restDurations || Array(Math.max(0, workoutConfig.peakCount - 1)).fill(workoutConfig.restDuration);
    const cooldownDuration = workoutConfig.cooldownTime * 60;

    let totalSeconds = 0;
    const zoneWidth = userProfile.zoneWidth || 10;

    function createSmoothTransition(startHR, endHR, duration, phase, startZone, endZone) {
        const steps = Math.floor(duration / 5);

        for (let i = 0; i < steps; i++) {
            const progress = i / steps;
            const easeProgress = 0.5 - 0.5 * Math.cos(progress * Math.PI);
            const currentHR = Math.round(startHR + (endHR - startHR) * easeProgress);
            
            const currentLower = Math.round(startZone.lower + (endZone.lower - startZone.lower) * easeProgress);
            const currentUpper = Math.round(startZone.upper + (endZone.upper - startZone.upper) * easeProgress);
            
            const targetHR = Math.round((currentLower + currentUpper) / 2);

            plan.push({
                phase: phase,
                targetHR: targetHR,
                lower: currentLower - zoneWidth/2,
                upper: currentUpper + zoneWidth/2
            });
            lowerPlan.push(currentLower - zoneWidth/2);
            upperPlan.push(currentUpper + zoneWidth/2);
            timeLabels.push(formatTime(totalSeconds));
            totalSeconds += 5;
        }
    }

    // Warmup
    const warmupZone = calculateTargetZone('warmup');
    const warmupStartHR = userProfile.restHR;
    const warmupEndHR = (warmupZone.lower + warmupZone.upper) / 2;
    const warmupStartZone = {lower: warmupStartHR, upper: warmupStartHR + zoneWidth};
    createSmoothTransition(warmupStartHR, warmupEndHR, warmupDuration, 'warmup', warmupStartZone, warmupZone);

    // Peaks and rests
    for (let peak = 0; peak < workoutConfig.peakCount; peak++) {
        const peakDuration = peakDurations[peak];
        const peakZone = calculateTargetZone('peak');
        const peakTargetHR = (peakZone.lower + peakZone.upper) / 2;

        const previousZone = peak === 0 ? warmupZone : calculateTargetZone('rest');
        const previousHR = (previousZone.lower + previousZone.upper) / 2;
        createSmoothTransition(previousHR, peakTargetHR, 30, 'peak', previousZone, peakZone);

        // Maintain peak
        for (let i = 30; i < peakDuration; i += 5) {
            const variation = Math.sin(i * 0.1) * 2;
            const baseLower = peakZone.lower + variation;
            const baseUpper = peakZone.upper + variation;
            const targetHR = Math.round((baseLower + baseUpper) / 2);
            
            plan.push({
                phase: 'peak',
                targetHR: targetHR,
                lower: baseLower - zoneWidth/2,
                upper: baseUpper + zoneWidth/2
            });
            lowerPlan.push(baseLower - zoneWidth/2);
            upperPlan.push(baseUpper + zoneWidth/2);
            timeLabels.push(formatTime(totalSeconds));
            totalSeconds += 5;
        }

        if (peak < workoutConfig.peakCount - 1) {
            const restDuration = restDurations[peak];
            const restZone = calculateTargetZone('rest');
            const restTargetHR = (restZone.lower + restZone.upper) / 2;

            createSmoothTransition(peakTargetHR, restTargetHR, 30, 'rest', peakZone, restZone);

            // Maintain rest
            for (let i = 30; i < restDuration; i += 5) {
                const variation = Math.sin(i * 0.1) * 2;
                const baseLower = restZone.lower + variation;
                const baseUpper = restZone.upper + variation;
                const targetHR = Math.round((baseLower + baseUpper) / 2);
                
                plan.push({
                    phase: 'rest',
                    targetHR: targetHR,
                    lower: baseLower - zoneWidth/2,
                    upper: baseUpper + zoneWidth/2
                });
                lowerPlan.push(baseLower - zoneWidth/2);
                upperPlan.push(baseUpper + zoneWidth/2);
                timeLabels.push(formatTime(totalSeconds));
                totalSeconds += 5;
            }
        }
    }

    // Cooldown
    const cooldownZone = calculateTargetZone('cooldown');
    const peakZoneEnd = calculateTargetZone('peak');
    const cooldownStartHR = (peakZoneEnd.lower + peakZoneEnd.upper) / 2;
    const cooldownEndHR = userProfile.restHR + 10;
    createSmoothTransition(cooldownStartHR, cooldownEndHR, cooldownDuration, 'cooldown', peakZoneEnd, cooldownZone);

    workoutState.fullWorkoutPlan = plan;
    workoutState.planTimeData = timeLabels;
    workoutState.fullLowerPlan = lowerPlan;
    workoutState.fullUpperPlan = upperPlan;
    workoutState.totalWorkoutTime = totalSeconds;
}

// Esikatselugraafi (overlay)
function initPreviewChart() {
    const canvas = document.getElementById('previewChart');
    if (!canvas || !canvas.getContext) {
        console.error('Preview canvas elementtiä ei löytynyt');
        return;
    }

    if (previewChart) {
        previewChart.destroy();
        previewChart = null;
    }

    const ctx = canvas.getContext('2d');

    const targetHRs = workoutState.fullWorkoutPlan.map(p => p.targetHR);
    const lowerBounds = workoutState.fullLowerPlan;
    const upperBounds = workoutState.fullUpperPlan;

    previewChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels: workoutState.planTimeData,
            datasets: [
                {
                    label: 'Tavoitesyke',
                    data: targetHRs,
                    borderColor: '#3b82f6',
                    backgroundColor: 'rgba(59, 130, 246, 0.15)',
                    borderWidth: 2,
                    tension: 0.4,
                    pointRadius: 0
                },
                {
                    label: 'Alaraja',
                    data: lowerBounds,
                    borderColor: '#10b981',
                    borderWidth: 1.5,
                    borderDash: [5, 5],
                    pointRadius: 0,
                    fill: false
                },
                {
                    label: 'Yläraja',
                    data: upperBounds,
                    borderColor: '#ef4444',
                    borderWidth: 1.5,
                    borderDash: [5, 5],
                    pointRadius: 0,
                    fill: false
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { 
                    display: true, 
                    position: 'top',
                    labels: { color: '#e5e7eb' }
                },
                tooltip: { mode: 'index', intersect: false }
            },
            scales: {
                x: {
                    title: { display: true, text: 'Aika', color: '#9ca3af' },
                    grid: { color: 'rgba(255, 255, 255, 0.1)' },
                    ticks: { color: '#9ca3af', maxTicksLimit: 10 }
                },
                y: {
                    beginAtZero: false,
                    min: userProfile.restHR - 10,
                    max: userProfile.maxHR + 10,
                    title: { display: true, text: 'Syke (bpm)', color: '#9ca3af' },
                    grid: { color: 'rgba(255, 255, 255, 0.1)' },
                    ticks: { color: '#9ca3af' }
                }
            }
        }
    });
}

// Pause or resume workout
function pauseResumeWorkout() {
    if (!workoutState.isActive) return;
    
    workoutState.isPaused = !workoutState.isPaused;
    if (workoutState.isPaused) releaseWorkoutWakeLock();
    else requestWorkoutWakeLock();
    const pauseBtn = document.getElementById('pauseResumeBtn');
    
    if (workoutState.isPaused) {
        if (pauseBtn) {
            pauseBtn.textContent = 'Jatka';
            pauseBtn.classList.remove('bg-yellow-600', 'hover:bg-yellow-700');
            pauseBtn.classList.add('bg-green-600', 'hover:bg-green-700');
        }
        
        if (workoutInterval) {
            clearInterval(workoutInterval);
            workoutInterval = null;
        }
        if (hrSimulationInterval) {
            clearInterval(hrSimulationInterval);
            hrSimulationInterval = null;
        }
        
        const statusEl = document.getElementById('zoneStatus');
        if (statusEl) {
            statusEl.textContent = 'Treeni keskeytetty';
            statusEl.className = 'text-lg font-medium zone-warning';
        }
        
    } else {
        if (pauseBtn) {
            pauseBtn.textContent = 'Keskeytä';
            pauseBtn.classList.remove('bg-green-600', 'hover:bg-green-700');
            pauseBtn.classList.add('bg-yellow-600', 'hover:bg-yellow-700');
        }
        
        startWorkoutTimer();
        if (!usingRealHRM) {
            startHRSimulation();
        }
        
        updateArrowIndicator();
    }
}

// Pidä näyttö hereillä aktiivisen treenin aikana, jos selain tukee Wake Lockia.
async function requestWorkoutWakeLock() {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible' || !workoutState.isActive || workoutState.isPaused) return;
    if (screenWakeLock || wakeLockRequestPending) return;
    wakeLockRequestPending = true;
    try {
        screenWakeLock = await navigator.wakeLock.request('screen');
        screenWakeLock.addEventListener('release', () => { screenWakeLock = null; });
    } catch (error) {
        console.info('Näytön hereilläpitoa ei voitu ottaa käyttöön:', error?.message || error);
    } finally { wakeLockRequestPending = false; }
}

async function releaseWorkoutWakeLock() {
    const lock = screenWakeLock;
    screenWakeLock = null;
    if (lock) { try { await lock.release(); } catch (_) {} }
}

function handleWorkoutVisibilityChange() {
    if (document.visibilityState === 'visible' && workoutState.isActive && !workoutState.isPaused) {
        requestWorkoutWakeLock();
    } else if (document.visibilityState !== 'visible') {
        // Selain vapauttaa näytön lukituksen taustalle siirryttäessä. Se otetaan uudelleen käyttöön palattaessa.
        releaseWorkoutWakeLock();
    }
}

// Start workout + esikatselu overlaynä
function startWorkout() {
    const peakCountInput = document.getElementById('peakCount');
    const workoutDurationInput = document.getElementById('workoutDuration');
    const workoutScreenEl = document.getElementById('workoutScreen');
    
    if (!peakCountInput || !workoutDurationInput || !workoutScreenEl) {
        console.error('Puuttuvia elementtejä');
        return;
    }
    
    const requestedPeakCount = Math.max(1, Math.min(10, parseInt(peakCountInput.value) || 3));
    const activityInput = document.getElementById('activityType');
    workoutConfig.activity = activityInput ? activityInput.value : 'bike';
    const totalMinutes = Math.max(5, Math.min(120, parseInt(workoutDurationInput.value) || 20));
    configureWorkoutTiming(totalMinutes, requestedPeakCount);
    peakCountInput.value = workoutConfig.peakCount;
    
    workoutStartedAt = new Date();
    workoutWasSimulation = !usingRealHRM;
    workoutSaveState = 'idle';
    updateHRSourceStatus();
    completedWorkoutRecord = null;
    workoutState = {
        isActive: true,
        isPaused: false,
        currentPhase: 'warmup',
        currentPeak: 0,
        elapsedTime: 0,
        currentHR: userProfile.restHR || 70,
        targetLower: 0,
        targetUpper: 0,
        hrData: [],
        timeData: [],
        phaseData: [],
        fullWorkoutPlan: [],
        planTimeData: [],
        fullLowerPlan: [],
        fullUpperPlan: [],
        totalWorkoutTime: 0
    };
    requestWorkoutWakeLock();
    
    generateWorkoutPlan();
    // Ensimmäinen sykepiste kuuluu aikaleimaan 00:00; näin tuloskäyrä ja
    // tavoitekäyrä pysyvät samassa aikajanassa myös lyhyissä harjoituksissa.
    workoutState.hrData = [workoutState.currentHR];
    
    hideAllScreens();
    workoutScreenEl.classList.remove('hidden');
    
    const canvas = document.getElementById('hrChart');
    if (canvas && canvas.getContext) {
        setTimeout(() => {
            initChart();
            updateTargetZone();
            updateWorkoutDisplay();
        }, 300);
    }

    // Esikatselu-overlay
    const overlay = document.getElementById('previewOverlay');
    if (overlay) {
        overlay.classList.remove('hidden');

        setTimeout(() => {
            initPreviewChart();
        }, 300);

        setTimeout(() => {
            overlay.classList.add('hidden');
            startWorkoutTimer();
            if (!usingRealHRM) {
                startHRSimulation();
            }
        }, PREVIEW_DURATION_MS);
    } else {
        // Varatoiminto
        startWorkoutTimer();
        if (!usingRealHRM) {
            startHRSimulation();
        }
    }
}

// Initialize heart rate chart
function initChart() {
    const canvas = document.getElementById('hrChart');
    if (!canvas || !canvas.getContext) {
        console.error('Canvas elementtiä ei löytynyt');
        return;
    }
    
    const ctx = canvas.getContext('2d');
    
    const targetHRs = workoutState.fullWorkoutPlan.map(p => p.targetHR);
    const lowerBounds = workoutState.fullLowerPlan;
    const upperBounds = workoutState.fullUpperPlan;
    
    const dynamicBackgroundPlugin = {
        id: 'dynamicBackground',
        beforeDraw: (chart) => {
            if (!workoutState.isActive || workoutState.elapsedTime === 0) return;
            
            const ctx = chart.ctx;
            const chartArea = chart.chartArea;
            const xScale = chart.scales.x;
            
            const visibleCount = 24;
            const currentIndex = Math.floor(workoutState.elapsedTime / 5);
            const halfWindow = Math.floor(visibleCount / 2);
            let startIndex = Math.max(0, currentIndex - halfWindow);
            let endIndex = Math.min(workoutState.fullWorkoutPlan.length, startIndex + visibleCount);
            
            if (endIndex === workoutState.fullWorkoutPlan.length) {
                startIndex = Math.max(0, endIndex - visibleCount);
            }
            
            const phaseColors = {
                'warmup': 'rgba(34, 197, 94, 0.3)',
                'peak': 'rgba(234, 88, 12, 0.3)',
                'rest': 'rgba(30, 64, 175, 0.3)',
                'cooldown': 'rgba(124, 58, 237, 0.3)'
            };
            
            let currentPhase = workoutState.fullWorkoutPlan[startIndex]?.phase;
            let phaseStartX = xScale.getPixelForValue(0);
            
            for (let i = startIndex; i < endIndex; i++) {
                const planItem = workoutState.fullWorkoutPlan[i];
                const visibleIndex = i - startIndex;
                const x = xScale.getPixelForValue(visibleIndex);
                
                if (planItem.phase !== currentPhase) {
                    ctx.fillStyle = phaseColors[currentPhase];
                    ctx.fillRect(phaseStartX, chartArea.top, x - phaseStartX, chartArea.height);
                    currentPhase = planItem.phase;
                    phaseStartX = x;
                }
            }
            
            if (currentPhase !== null) {
                const lastVisibleIndex = endIndex - startIndex - 1;
                const lastX = xScale.getPixelForValue(lastVisibleIndex);
                ctx.fillStyle = phaseColors[currentPhase];
                ctx.fillRect(phaseStartX, chartArea.top, lastX - phaseStartX + 1, chartArea.height);
            }
        }
    };
    
    hrChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels: workoutState.planTimeData.slice(0, 24),
            datasets: [
                {
                    label: 'Syke',
                    data: [],
                    borderColor: '#3b82f6',
                    backgroundColor: 'rgba(59, 130, 246, 0.2)',
                    borderWidth: 3,
                    tension: 0.4,
                    pointRadius: 0,
                    pointHoverRadius: 5,
                    order: 1
                }, {
                    label: 'Alaraja',
                    data: lowerBounds.slice(0, 24),
                    borderColor: '#10b981',
                    borderWidth: 3,
                    borderDash: [5, 5],
                    pointRadius: 0,
                    fill: false,
                    order: 2
                }, {
                    label: 'Yläraja',
                    data: upperBounds.slice(0, 24),
                    borderColor: '#ef4444',
                    borderWidth: 3,
                    borderDash: [5, 5],
                    pointRadius: 0,
                    fill: false,
                    order: 2
                }, {
                    label: 'Tuleva suunnitelma',
                    data: targetHRs.slice(0, 24),
                    borderColor: 'rgba(156, 163, 175, 0.4)',
                    backgroundColor: 'rgba(156, 163, 175, 0.1)',
                    borderWidth: 2,
                    borderDash: [10, 5],
                    pointRadius: 0,
                    fill: false,
                    order: 1
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    mode: 'index',
                    intersect: false,
                    callbacks: {
                        label: function(context) {
                            let label = context.dataset.label || '';
                            if (label) label += ': ';
                            if (context.parsed.y !== null) {
                                label += context.parsed.y + ' bpm';
                            }
                            return label;
                        }
                    }
                },
                dynamicBackground: {}
            },
            scales: {
                x: { display: false },
                y: {
                    beginAtZero: false,
                    min: userProfile.restHR - 10,
                    max: userProfile.maxHR + 10,
                    grid: { color: 'rgba(255, 255, 255, 0.1)' },
                    ticks: { color: '#9ca3af' }
                }
            },
            interaction: {
                mode: 'nearest',
                axis: 'x',
                intersect: false
            }
        },
        plugins: [dynamicBackgroundPlugin]
    });
}

// Start workout timer
function startWorkoutTimer() {
    workoutInterval = setInterval(() => {
        if (!workoutState.isActive || workoutState.isPaused) return;
        
        workoutState.elapsedTime++;
        updatePhase();
        updateWorkoutDisplay();
        updateChart();
        
    }, 1000);
}

// Simulate heart rate
function startHRSimulation() {
    hrSimulationInterval = setInterval(() => {
        if (!workoutState.isActive || workoutState.isPaused || usingRealHRM) return;
        
        const target = (workoutState.targetLower + workoutState.targetUpper) / 2;
        const current = workoutState.currentHR;
        
        let newHR;
        if (current < target) {
            newHR = current + Math.random() * 3 + 1;
        } else if (current > target) {
            newHR = current - Math.random() * 3 - 1;
        } else {
            newHR = current + (Math.random() - 0.5) * 2;
        }
        
        newHR += (Math.random() - 0.5) * 2;
        newHR = Math.max(userProfile.restHR, Math.min(userProfile.maxHR, newHR));
        
        workoutState.currentHR = Math.round(newHR);
        updateArrowIndicator();
        
    }, 2000);
}

// Päivitä vaihe suoraan samasta suunnitelmasta, jota graafi ja sykeohje käyttävät.
function updatePhase() {
    if (workoutState.elapsedTime >= workoutState.totalWorkoutTime) {
        completeWorkout();
        return;
    }

    const plan = workoutState.fullWorkoutPlan;
    if (!plan.length) return;
    const index = Math.max(0, Math.min(Math.floor(workoutState.elapsedTime / 5), plan.length - 1));
    workoutState.currentPhase = plan[index].phase;

    let peakNumber = 0;
    let previousPhase = '';
    for (let i = 0; i <= index; i++) {
        const phase = plan[i].phase;
        if (phase === 'peak' && previousPhase !== 'peak') peakNumber++;
        previousPhase = phase;
    }
    workoutState.currentPeak = Math.max(1, peakNumber);
    updateTargetZone();
}

// Update target zone
function updateTargetZone() {
    // Käytä samaa 5 sekunnin suunnitelmaa kuin graafissa. Näin ohje,
    // näytettävät rajat ja graafinen siirtymä pysyvät synkronissa.
    const plan = workoutState.fullWorkoutPlan || [];
    if (!plan.length) {
        const zone = calculateTargetZone(workoutState.currentPhase);
        workoutState.targetLower = zone.lower;
        workoutState.targetUpper = zone.upper;
        return;
    }

    const position = Math.max(0, Math.min(workoutState.elapsedTime / 5, plan.length - 1));
    const index = Math.floor(position);
    const fraction = position - index;
    const current = plan[index];
    const next = plan[Math.min(index + 1, plan.length - 1)];

    workoutState.targetLower = Math.round(current.lower + (next.lower - current.lower) * fraction);
    workoutState.targetUpper = Math.round(current.upper + (next.upper - current.upper) * fraction);
}

// Update arrow indicator
function updateArrowIndicator() {
    const current = workoutState.currentHR;
    const lower = workoutState.targetLower;
    const upper = workoutState.targetUpper;
    
    const arrowEl = document.getElementById('arrowIndicator');
    const statusEl = document.getElementById('zoneStatus');
    
    if (!arrowEl || !statusEl) return;
    
    if (current < lower) {
        arrowEl.textContent = '↑';
        arrowEl.className = 'text-4xl arrow-up';
        statusEl.textContent = 'Nosta sykettä';
        statusEl.className = 'text-lg font-medium zone-good';
    } else if (current > upper) {
        arrowEl.textContent = '↓';
        arrowEl.className = 'text-4xl arrow-down';
        statusEl.textContent = 'Laske sykettä';
        statusEl.className = 'text-lg font-medium zone-bad';
    } else {
        arrowEl.textContent = '→';
        arrowEl.className = 'text-4xl arrow-neutral';
        statusEl.textContent = 'Hyvä alueella!';
        statusEl.className = 'text-lg font-medium zone-good';
    }
}

// Update workout display
function updateWorkoutDisplay() {
    const currentHREl = document.getElementById('currentHR');
    const currentPhaseEl = document.getElementById('currentPhase');
    const currentPeakEl = document.getElementById('currentPeak');
    const elapsedEl = document.getElementById('elapsedTime');
    const totalDisplayEl = document.getElementById('totalTimeDisplay');
    const lowerTargetEl = document.getElementById('lowerTarget');
    const upperTargetEl = document.getElementById('upperTarget');
    
    if (currentHREl) currentHREl.textContent = workoutState.currentHR;
    if (currentPhaseEl) currentPhaseEl.textContent = getPhaseText(workoutState.currentPhase);
    if (currentPeakEl) currentPeakEl.textContent = `${workoutState.currentPeak} / ${workoutConfig.peakCount}`;
    
    const elapsedMinutes = Math.floor(workoutState.elapsedTime / 60);
    const elapsedSeconds = workoutState.elapsedTime % 60;
    const totalMinutes = Math.floor(workoutState.totalWorkoutTime / 60);
    const totalSeconds = workoutState.totalWorkoutTime % 60;
    
    if (elapsedEl) {
        elapsedEl.textContent = `${elapsedMinutes.toString().padStart(2, '0')}:${elapsedSeconds.toString().padStart(2, '0')}`;
    }
    if (totalDisplayEl) {
        totalDisplayEl.textContent = `${totalMinutes.toString().padStart(2, '0')}:${totalSeconds.toString().padStart(2, '0')}`;
    }
    if (lowerTargetEl) lowerTargetEl.textContent = workoutState.targetLower;
    if (upperTargetEl) upperTargetEl.textContent = workoutState.targetUpper;
    updateArrowIndicator();
}

// Get phase text in Finnish
function getPhaseText(phase) {
    switch(phase) {
        case 'warmup': return 'Lämmittely';
        case 'peak': return 'Huippu';
        case 'rest': return 'Lepo';
        case 'cooldown': return 'Jäähdyttely';
        default: return phase;
    }
}

// Format time
function formatTime(seconds) {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

// Update chart
function updateChart() {
    if (!hrChart) return;
    
    if (workoutState.elapsedTime % 5 === 0) {
        const currentIndex = Math.floor(workoutState.elapsedTime / 5);
        const visibleCount = 24;
        const halfWindow = Math.floor(visibleCount / 2);
        let startIndex = Math.max(0, currentIndex - halfWindow);
        let endIndex = Math.min(workoutState.fullWorkoutPlan.length, startIndex + visibleCount);
        
        if (endIndex === workoutState.fullWorkoutPlan.length) {
            startIndex = Math.max(0, endIndex - visibleCount);
        }
        
        workoutState.hrData.push(workoutState.currentHR);
        
        const hrDataset = hrChart.data.datasets.find(ds => ds.label === 'Syke');
        if (hrDataset) {
            hrDataset.data = workoutState.hrData.slice(startIndex, endIndex);
        }
        
        const lowerDataset = hrChart.data.datasets.find(ds => ds.label === 'Alaraja');
        const upperDataset = hrChart.data.datasets.find(ds => ds.label === 'Yläraja');
        const targetDataset = hrChart.data.datasets.find(ds => ds.label === 'Tuleva suunnitelma');
        
        if (lowerDataset && upperDataset && targetDataset) {
            lowerDataset.data = workoutState.fullLowerPlan.slice(startIndex, endIndex);
            upperDataset.data = workoutState.fullUpperPlan.slice(startIndex, endIndex);
            targetDataset.data = workoutState.fullWorkoutPlan.map(p => p.targetHR).slice(startIndex, endIndex);
        }
        
        hrChart.data.labels = workoutState.planTimeData.slice(startIndex, endIndex);
        hrChart.update('none');
    }
}

// Luonnollisesti loppuun suoritettu harjoitus siirtyy tulosnäkymään.
function completeWorkout() {
    releaseWorkoutWakeLock();
    workoutState.isActive = false;
    workoutState.isPaused = false;
    if (workoutInterval) { clearInterval(workoutInterval); workoutInterval = null; }
    if (hrSimulationInterval) { clearInterval(hrSimulationInterval); hrSimulationInterval = null; }
    setTimeout(showResults, 100);
}

// Käyttäjän painama Lopeta tarkoittaa keskeytystä: tuloksia ei tallenneta historiaan.
function stopWorkout() {
    releaseWorkoutWakeLock();
    workoutState.isActive = false;
    workoutState.isPaused = false;
    if (workoutInterval) { clearInterval(workoutInterval); workoutInterval = null; }
    if (hrSimulationInterval) { clearInterval(hrSimulationInterval); hrSimulationInterval = null; }
    alert('Treeni keskeytettiin. Sitä ei tallenneta.');
    resetApp();
}

// Arvioi energiankulutus Keytelin sykepohjaisella yhtälöllä.
// Tulos on karkea kokonaiskulutuksen arvio, ei mittaustulos.
function estimateCalories(avgHR, durationSeconds) {
    const weight = Number(userProfile.weight);
    const age = Number(userProfile.age);
    const sex = userProfile.sex;
    if (!Number.isFinite(weight) || weight < 30 || weight > 250 ||
        !Number.isFinite(age) || age < 18 || age > 100 ||
        !['male', 'female'].includes(sex) || !avgHR || durationSeconds <= 0) {
        return null;
    }

    const kcalPerMinute = sex === 'male'
        ? (-55.0969 + 0.6309 * avgHR + 0.1988 * weight + 0.2017 * age) / 4.184
        : (-20.4022 + 0.4472 * avgHR - 0.1263 * weight + 0.074 * age) / 4.184;

    return Math.max(0, Math.round(kcalPerMinute * (durationSeconds / 60)));
}

// Show results
function showResults() {
    hideAllScreens();
    document.getElementById('resultsScreen').classList.remove('hidden');
    
    const samples = workoutState.hrData.filter(Number.isFinite);
    const avgHR = samples.length ? Math.round(samples.reduce((a, b) => a + b, 0) / samples.length) : 0;
    const maxHR = samples.length ? Math.max(...samples) : 0;
    const minHR = samples.length ? Math.min(...samples) : 0;
    const compliance = calculateZoneCompliance();
    const calories = estimateCalories(avgHR, workoutState.elapsedTime);

    document.getElementById('avgHR').textContent = samples.length ? avgHR + ' bpm' : '-- bpm';
    document.getElementById('maxWorkoutHR').textContent = samples.length ? maxHR + ' bpm' : '-- bpm';
    document.getElementById('minWorkoutHR').textContent = samples.length ? minHR + ' bpm' : '-- bpm';
    document.getElementById('totalTime').textContent = formatTime(workoutState.elapsedTime);
    document.getElementById('zoneCompliance').textContent = compliance.percentage + '%';
    document.getElementById('score').textContent = compliance.score;
    const caloriesEl = document.getElementById('caloriesBurned');
    const calorieNoteEl = document.getElementById('calorieNote');
    if (caloriesEl) caloriesEl.textContent = calories === null ? '-- kcal' : calories + ' kcal';
    if (calorieNoteEl) calorieNoteEl.textContent = calories === null
        ? 'Lisää profiiliin paino, ikä ja laskentaprofiili saadaksesi arvion.'
        : 'Sykepohjainen kokonaiskulutuksen arvio · ' + (workoutConfig.activity === 'bike' ? 'kuntopyörä' : 'crosstrainer');
    
    const samplesForSave = workoutState.hrData.filter(Number.isFinite);
    const averageForSave = samplesForSave.length ? Math.round(samplesForSave.reduce((a,b)=>a+b,0)/samplesForSave.length) : null;
    const complianceForSave = calculateZoneCompliance();
    completedWorkoutRecord = {
        started_at: (workoutStartedAt || new Date()).toISOString(),
        activity: workoutConfig.activity === 'cross' ? 'cross' : 'bike',
        workout_level: ['easy','medium','hard'].includes(workoutConfig.level) ? workoutConfig.level : 'medium',
        peak_count: Math.max(1, Math.min(10, Number(workoutConfig.peakCount) || 1)),
        duration_seconds: Math.max(1, Number(workoutState.elapsedTime) || 1),
        average_hr: averageForSave,
        minimum_hr: samplesForSave.length ? Math.min(...samplesForSave) : null,
        maximum_hr: samplesForSave.length ? Math.max(...samplesForSave) : null,
        calories: calories,
        in_zone_percent: complianceForSave.percentage,
        workout_data: {
            time: workoutState.planTimeData,
            heart_rate: workoutState.hrData,
            lower: workoutState.fullLowerPlan,
            upper: workoutState.fullUpperPlan,
            phases: workoutState.fullWorkoutPlan.map(p => p.phase),
            phase_timing: workoutState.fullWorkoutPlan.map(p => ({phase:p.phase, targetHR:p.targetHR}))
        }
    };
    workoutSaveState = 'idle';
    const eligible = !workoutWasSimulation && samplesForSave.length > 0;
    const eligibilityEl = document.getElementById('saveEligibility');
    const saveBtn = document.getElementById('saveWorkoutBtn');
    if (saveBtn) saveBtn.textContent = 'Tallenna treeni';
    if (eligibilityEl) eligibilityEl.textContent = eligible
        ? 'Tämä oli oikealla Bluetooth-sykemittarilla tehty treeni. Voit tallentaa sen tai hylätä sen.'
        : 'Simulaatiotreeniä tai ilman todellista sykedataa tehtyä harjoitusta ei tallenneta treenihistoriaan.';
    if (saveBtn) saveBtn.disabled = !eligible;
    const savePanel = document.getElementById('saveWorkoutPanel');
    if (savePanel) savePanel.classList.remove('hidden');
    const saveStatus = document.getElementById('saveStatus');
    if (saveStatus) saveStatus.textContent = eligible ? '' : 'Tallennus ei ole käytettävissä tässä harjoituksessa.';

    setTimeout(() => {
        const canvas = document.getElementById('resultsChart');
        if (canvas && canvas.offsetParent !== null) {
            initResultsChart();
        }
    }, 300);
}

// Reset app
function resetApp() {
    releaseWorkoutWakeLock();
    completedWorkoutRecord = null;
    workoutState = {
        isActive: false,
        isPaused: false,
        currentPhase: 'warmup',
        currentPeak: 0,
        elapsedTime: 0,
        currentHR: userProfile.restHR || 70,
        targetLower: 0,
        targetUpper: 0,
        hrData: [],
        timeData: [],
        phaseData: [],
        fullWorkoutPlan: [],
        planTimeData: [],
        fullLowerPlan: [],
        fullUpperPlan: [],
        totalWorkoutTime: 0
    };
    
    if (workoutInterval) {
        clearInterval(workoutInterval);
        workoutInterval = null;
    }
    if (hrSimulationInterval) {
        clearInterval(hrSimulationInterval);
        hrSimulationInterval = null;
    }
    
    if (hrChart) {
        hrChart.destroy();
        hrChart = null;
    }
    if (resultsChart) {
        resultsChart.destroy();
        resultsChart = null;
    }
    if (previewChart) {
        previewChart.destroy();
        previewChart = null;
    }

    const overlay = document.getElementById('previewOverlay');
    if (overlay) overlay.classList.add('hidden');
    
    if (hrmCharacteristic) {
        hrmCharacteristic.stopNotifications().catch(e => console.error(e));
    }
    if (hrmDevice && hrmDevice.gatt.connected) {
        hrmDevice.gatt.disconnect();
    }
    
    const hrmStatus = document.getElementById('hrmStatus');
    const connectBtn = document.getElementById('connectHRMBtn');
    const pauseBtn = document.getElementById('pauseResumeBtn');
    
    if (hrmStatus) hrmStatus.textContent = 'Ei yhdistetty - käytössä simulaatio';
    if (connectBtn) {
        connectBtn.textContent = 'Yhdistä Bluetooth-sykemittari';
        connectBtn.classList.remove('bg-green-600');
        connectBtn.classList.add('bg-blue-600', 'hover:bg-blue-700');
        connectBtn.disabled = false;
    }
    if (pauseBtn) {
        pauseBtn.textContent = 'Keskeytä';
        pauseBtn.classList.remove('bg-green-600', 'hover:bg-green-700');
        pauseBtn.classList.add('bg-yellow-600', 'hover:bg-yellow-700');
    }
    
    usingRealHRM = false;
    hrmDevice = null;
    hrmCharacteristic = null;
    
    showWorkoutSetupScreen();
}

// Initialize results chart
function initResultsChart() {
    const canvas = document.getElementById('resultsChart');
    if (!canvas || !canvas.getContext) {
        console.error('Results canvas elementtiä ei löytynyt');
        return;
    }
    
    const ctx = canvas.getContext('2d');
    
    const phaseColors = {
        'warmup': 'rgba(34, 197, 94, 0.3)',
        'peak': 'rgba(234, 88, 12, 0.3)',
        'rest': 'rgba(30, 64, 175, 0.3)',
        'cooldown': 'rgba(124, 58, 237, 0.3)'
    };
    
    resultsChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels: workoutState.planTimeData,
            datasets: [
                {
                    label: 'Toteutunut syke',
                    data: workoutState.hrData,
                    borderColor: '#3b82f6',
                    backgroundColor: 'rgba(59, 130, 246, 0.2)',
                    borderWidth: 3,
                    tension: 0.4,
                    pointRadius: 0,
                    pointHoverRadius: 5
                }, {
                    label: 'Alaraja',
                    data: workoutState.fullLowerPlan,
                    borderColor: '#10b981',
                    borderWidth: 2,
                    borderDash: [5, 5],
                    pointRadius: 0
                }, {
                    label: 'Yläraja',
                    data: workoutState.fullUpperPlan,
                    borderColor: '#ef4444',
                    borderWidth: 2,
                    borderDash: [5, 5],
                    pointRadius: 0
                }, {
                    label: 'Tavoitesyke',
                    data: workoutState.fullWorkoutPlan.map(p => p.targetHR),
                    borderColor: 'rgba(156, 163, 175, 0.5)',
                    borderWidth: 1,
                    borderDash: [10, 5],
                    pointRadius: 0
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: true, position: 'top' },
                tooltip: { mode: 'index', intersect: false }
            },
            scales: {
                x: {
                    title: { display: true, text: 'Aika', color: '#9ca3af' },
                    grid: { color: 'rgba(255, 255, 255, 0.1)' },
                    ticks: { color: '#9ca3af' }
                },
                y: {
                    beginAtZero: false,
                    min: userProfile.restHR - 10,
                    max: userProfile.maxHR + 10,
                    title: { display: true, text: 'Syke (bpm)', color: '#9ca3af' },
                    grid: { color: 'rgba(255, 255, 255, 0.1)' },
                    ticks: { color: '#9ca3af' }
                }
            }
        }
    });
    
    const backgroundPlugin = {
        id: 'phaseBackgrounds',
        beforeDraw: (chart) => {
            const ctx = chart.ctx;
            const chartArea = chart.chartArea;
            const xScale = chart.scales.x;
            
            let currentPhase = workoutState.fullWorkoutPlan[0]?.phase;
            let phaseStartX = xScale.getPixelForValue(0);
            
            for (let i = 0; i < workoutState.fullWorkoutPlan.length; i++) {
                const planItem = workoutState.fullWorkoutPlan[i];
                const x = xScale.getPixelForValue(i);
                
                if (planItem.phase !== currentPhase) {
                    ctx.fillStyle = phaseColors[currentPhase];
                    ctx.fillRect(phaseStartX, chartArea.top, x - phaseStartX, chartArea.height);
                    currentPhase = planItem.phase;
                    phaseStartX = x;
                }
            }
            
            const lastX = xScale.getPixelForValue(workoutState.fullWorkoutPlan.length - 1);
            ctx.fillStyle = phaseColors[currentPhase];
            ctx.fillRect(phaseStartX, chartArea.top, lastX - phaseStartX + 1, chartArea.height);
        }
    };
    
    if (resultsChart.plugins && typeof resultsChart.plugins.register === 'function') {
        resultsChart.plugins.register(backgroundPlugin);
        resultsChart.update();
    } else if (typeof Chart !== 'undefined' && typeof Chart.register === 'function') {
        Chart.register(backgroundPlugin);
        resultsChart.update();
    } else {
        console.warn('Taustapluginia ei voitu rekisteröidä (Chart.js-versio).');
    }
}

// Calculate zone compliance
function calculateZoneCompliance() {
    let inZoneCount = 0;
    let validCount = 0;
    for (let i = 0; i < workoutState.hrData.length; i++) {
        const hr = workoutState.hrData[i];
        const lower = workoutState.fullLowerPlan[i];
        const upper = workoutState.fullUpperPlan[i];
        if (!Number.isFinite(hr) || !Number.isFinite(lower) || !Number.isFinite(upper)) continue;
        validCount++;
        if (hr >= lower && hr <= upper) inZoneCount++;
    }
    const percentage = validCount ? Math.round((inZoneCount / validCount) * 100) : 0;
    return { percentage, score: percentage * 10 };
}

// Download results
function downloadResults() {
    const results = {
        timestamp: new Date().toISOString(),
        profile: userProfile,
        config: workoutConfig,
        activity: workoutConfig.activity,
        estimatedCalories: estimateCalories(
            workoutState.hrData.length ? Math.round(workoutState.hrData.reduce((a, b) => a + b, 0) / workoutState.hrData.length) : 0,
            workoutState.elapsedTime
        ),
        stats: {
            avgHR: document.getElementById('avgHR').textContent,
            maxHR: document.getElementById('maxWorkoutHR').textContent,
            minHR: document.getElementById('minWorkoutHR').textContent,
            totalTime: document.getElementById('totalTime').textContent,
            zoneCompliance: document.getElementById('zoneCompliance').textContent,
            score: document.getElementById('score').textContent
        },
        data: {
            time: workoutState.planTimeData,
            hr: workoutState.hrData,
            lower: workoutState.fullLowerPlan,
            upper: workoutState.fullUpperPlan,
            phases: workoutState.fullWorkoutPlan.map(p => p.phase)
        }
    };
    
    const blob = new Blob([JSON.stringify(results, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `treeni_${new Date().toISOString().slice(0, 10)}_${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

// ---------- Alustus: ei enää window.onloadia ----------

function setAuthMessage(message, isError=false) {
    const el = document.getElementById('authMessage');
    if (el) { el.textContent = message; el.className = 'text-xs mt-2 ' + (isError ? 'text-red-300' : 'text-gray-300'); }
}
function setSaveMessage(message, isError=false) {
    const el = document.getElementById('saveStatus');
    if (el) { el.textContent = message; el.className = 'text-xs mt-2 ' + (isError ? 'text-red-300' : 'text-gray-300'); }
}
function updateAuthUI() {
    const panel = document.getElementById('accountPanel');
    const signedOut = document.getElementById('signedOutControls');
    const signedIn = document.getElementById('signedInControls');
    const state = document.getElementById('accountState');
    const email = document.getElementById('signedInEmail');
    if (panel) panel.classList.remove('hidden');
    if (signedOut) signedOut.classList.toggle('hidden', !!currentUser);
    if (signedIn) signedIn.classList.toggle('hidden', !currentUser);
    if (state) state.textContent = currentUser ? 'Kirjautunut' : 'Ei kirjautunut';
    if (email) email.textContent = currentUser?.email || '';
    const historyStatus = document.getElementById('historyStatus');
    if (historyStatus && !currentUser) historyStatus.textContent = 'Kirjaudu sisään nähdäksesi synkronoidut treenit.';
    if (historyStatus && currentUser && !historyStatus.textContent) historyStatus.textContent = 'Päivitä hakeaksesi treenit.';
}
async function initializeCloud() {
    if (!window.supabase || !SUPABASE_URL || !SUPABASE_ANON_KEY) {
        setAuthMessage('Pilvipalvelun asetukset puuttuvat. Sovelluksen paikallinen käyttö toimii edelleen.');
        updateAuthUI(); return;
    }
    try {
        supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
        const { data, error } = await supabaseClient.auth.getSession();
        if (error) throw error;
        currentUser = data.session?.user || null;
        supabaseClient.auth.onAuthStateChange((_event, session) => {
            currentUser = session?.user || null;
            updateAuthUI();
            if (currentUser) { syncPendingWorkouts(); loadWorkoutHistory(); }
        });
        updateAuthUI();
        if (currentUser) { setAuthMessage('Kirjautuminen kunnossa.'); await syncPendingWorkouts(); await loadWorkoutHistory(); }
    } catch (e) { setAuthMessage('Yhteys Supabaseen epäonnistui: ' + e.message, true); }
}
async function sendLoginLink() {
    const email = document.getElementById('authEmail')?.value?.trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setAuthMessage('Tarkista sähköpostiosoite.', true); return; }
    if (!supabaseClient) { setAuthMessage('Supabase-asetukset puuttuvat.'); return; }
    const { error } = await supabaseClient.auth.signInWithOtp({ email, options: { emailRedirectTo: location.href.split('#')[0] } });
    if (error) setAuthMessage('Kirjautumislinkin lähetys epäonnistui: ' + error.message, true);
    else setAuthMessage('Kirjautumislinkki lähetetty. Avaa sähköposti ja klikkaa linkkiä tällä laitteella.');
}
async function signOutUser() {
    if (!supabaseClient) return;
    const { error } = await supabaseClient.auth.signOut();
    if (error) setAuthMessage('Uloskirjautuminen epäonnistui: ' + error.message, true);
    else { currentUser = null; updateAuthUI(); setAuthMessage('Kirjauduit ulos.'); }
}
function getPendingWorkouts() { try { return JSON.parse(localStorage.getItem(LOCAL_PENDING_KEY) || '[]'); } catch (_) { return []; } }
function setPendingWorkouts(items) { try { localStorage.setItem(LOCAL_PENDING_KEY, JSON.stringify(items)); } catch (_) {} }
async function saveCompletedWorkout() {
    if (!completedWorkoutRecord || workoutSaveState !== 'idle') return;
    if (workoutWasSimulation || !workoutState.hrData.some(Number.isFinite)) { setSaveMessage('Simulaatioita ei tallenneta.', true); return; }
    workoutSaveState = 'saving';
    const saveBtn = document.getElementById('saveWorkoutBtn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Tallennetaan...'; }
    const comment = document.getElementById('workoutComment')?.value?.trim() || null;
    const record = {...completedWorkoutRecord, comment};
    if (!currentUser || !supabaseClient) {
        const pending = getPendingWorkouts(); pending.push(record); setPendingWorkouts(pending);
        workoutSaveState = 'saved';
        if (saveBtn) saveBtn.textContent = 'Tallennettu laitteelle';
        setSaveMessage('Treeni tallennettiin tämän laitteen odotusjonoon. Kirjaudu sisään ja synkronoi myöhemmin.');
        return;
    }
    const { error } = await supabaseClient.from('workouts').insert({...record, user_id: currentUser.id});
    if (error) {
        const pending=getPendingWorkouts(); pending.push(record); setPendingWorkouts(pending);
        workoutSaveState = 'saved';
        if (saveBtn) saveBtn.textContent = 'Tallennettu laitteelle';
        setSaveMessage('Pilvitallennus ei onnistunut. Treeni jäi tämän laitteen odotusjonoon: ' + error.message, true);
    } else {
        workoutSaveState = 'saved';
        if (saveBtn) saveBtn.textContent = 'Treeni tallennettu';
        setSaveMessage('Treeni tallennettu turvallisesti pilveen.');
        await loadWorkoutHistory();
    }
}

async function syncPendingWorkouts() {
    if (!currentUser || !supabaseClient) return;
    const pending = getPendingWorkouts(); if (!pending.length) return;
    const remaining=[];
    for (const record of pending) {
        const { error } = await supabaseClient.from('workouts').insert({...record, user_id: currentUser.id});
        if (error) remaining.push(record);
    }
    setPendingWorkouts(remaining);
    if (!remaining.length) setAuthMessage('Paikalliset odottavat treenit synkronoituivat pilveen.');
}
async function loadWorkoutHistory() {
    const status = document.getElementById('historyStatus'); const list = document.getElementById('historyList');
    if (!currentUser || !supabaseClient) return;
    if (status) status.textContent = 'Haetaan treenejä...';
    const { data, error } = await supabaseClient.from('workouts').select('id,started_at,activity,workout_level,duration_seconds,average_hr,maximum_hr,calories,comment').order('started_at',{ascending:false}).limit(30);
    if (error) { if(status) status.textContent='Treenien haku epäonnistui: '+error.message; return; }
    if (list) list.innerHTML='';
    if (!data?.length) { if(status) status.textContent='Ei vielä tallennettuja treenejä.'; return; }
    if (status) status.textContent='Viimeisimmät '+data.length+' treeniä';
    for (const row of data) {
        const item=document.createElement('div'); item.className='bg-gray-800 rounded-lg p-3 text-sm';
        const date=new Date(row.started_at).toLocaleString('fi-FI');
        const activity=row.activity==='cross'?'Crosstrainer':'Kuntopyörä';
        const level={easy:'Helppo',medium:'Keski',hard:'Raskas'}[row.workout_level]||row.workout_level;
        item.innerHTML='';
        const title=document.createElement('div'); title.className='font-semibold'; title.textContent=date+' · '+activity+' · '+level;
        const details=document.createElement('div'); details.className='text-xs text-gray-400 mt-1'; details.textContent=Math.round(row.duration_seconds/60)+' min · keskisyke '+(row.average_hr??'–')+' · maksimi '+(row.maximum_hr??'–')+' · '+(row.calories??'–')+' kcal';
        item.append(title,details);
        if(row.comment){const c=document.createElement('p');c.className='text-xs text-gray-300 mt-1';c.textContent=row.comment;item.append(c);}
        const actions=document.createElement('div'); actions.className='flex justify-end mt-2';
        const removeBtn=document.createElement('button'); removeBtn.type='button'; removeBtn.className='text-xs text-red-300 hover:text-red-200 border border-red-900 rounded px-3 py-1'; removeBtn.textContent='Poista treeni';
        removeBtn.addEventListener('click', () => deleteWorkout(row.id, removeBtn));
        actions.append(removeBtn); item.append(actions);
        list.append(item);
    }
}

async function deleteWorkout(workoutId, button) {
    if (!currentUser || !supabaseClient || !workoutId) return;
    if (!confirm('Haluatko varmasti poistaa tämän treenin treenihistoriasta? Tätä ei voi perua.')) return;
    if (button) { button.disabled = true; button.textContent = 'Poistetaan...'; }
    const { error } = await supabaseClient.from('workouts').delete().eq('id', workoutId).eq('user_id', currentUser.id);
    if (error) {
        if (button) { button.disabled = false; button.textContent = 'Poista treeni'; }
        const status = document.getElementById('historyStatus');
        if (status) status.textContent = 'Treenin poistaminen epäonnistui: ' + error.message;
        return;
    }
    await loadWorkoutHistory();
}

function initApp() {
    try {
        const saveProfileBtn = document.getElementById('saveProfileBtn');
        const settingsBtn = document.getElementById('settingsBtn');
        const connectHRMBtn = document.getElementById('connectHRMBtn');
        const easyBtn = document.getElementById('easyBtn');
        const mediumBtn = document.getElementById('mediumBtn');
        const hardBtn = document.getElementById('hardBtn');
        const startWorkoutBtn = document.getElementById('startWorkoutBtn');
        const pauseResumeBtn = document.getElementById('pauseResumeBtn');
        const stopWorkoutBtn = document.getElementById('stopWorkoutBtn');
        const resetAppBtn = document.getElementById('resetAppBtn');
        const downloadResultsBtn = document.getElementById('downloadResultsBtn');
        document.getElementById('sendMagicLinkBtn')?.addEventListener('click', sendLoginLink);
        document.getElementById('signOutBtn')?.addEventListener('click', signOutUser);
        document.getElementById('saveWorkoutBtn')?.addEventListener('click', saveCompletedWorkout);
        document.getElementById('discardWorkoutBtn')?.addEventListener('click', () => { completedWorkoutRecord=null; const b=document.getElementById('saveWorkoutBtn'); if(b) b.disabled=true; setSaveMessage('Treeni hylättiin eikä sitä tallenneta.'); });
        document.getElementById('refreshHistoryBtn')?.addEventListener('click', loadWorkoutHistory);
        document.addEventListener('visibilitychange', handleWorkoutVisibilityChange);
        initializeCloud();
        updateHRSourceStatus();
        const workoutDurationInput = document.getElementById('workoutDuration');
        const peakCountInput = document.getElementById('peakCount');
        const activityTypeInput = document.getElementById('activityType');
        
        if (saveProfileBtn) saveProfileBtn.addEventListener('click', saveProfile);
        if (settingsBtn) settingsBtn.addEventListener('click', showProfileScreen);
        if (connectHRMBtn) connectHRMBtn.addEventListener('click', connectHRM);
        if (easyBtn) easyBtn.addEventListener('click', () => selectLevel('easy'));
        if (mediumBtn) mediumBtn.addEventListener('click', () => selectLevel('medium'));
        if (hardBtn) hardBtn.addEventListener('click', () => selectLevel('hard'));
        if (startWorkoutBtn) startWorkoutBtn.addEventListener('click', startWorkout);
        if (pauseResumeBtn) pauseResumeBtn.addEventListener('click', pauseResumeWorkout);
        if (stopWorkoutBtn) stopWorkoutBtn.addEventListener('click', stopWorkout);
        if (resetAppBtn) resetAppBtn.addEventListener('click', resetApp);
        if (downloadResultsBtn) downloadResultsBtn.addEventListener('click', downloadResults);
        if (activityTypeInput) activityTypeInput.addEventListener('change', () => { workoutConfig.activity = activityTypeInput.value; });
        
        if (workoutDurationInput) {
            workoutDurationInput.addEventListener('input', updateDurationsFromTotal);
        }
        if (peakCountInput) {
            peakCountInput.addEventListener('input', updateDurationsFromTotal);
        }
        
        updateDurationsFromTotal();
        loadProfile();
    } catch (error) {
        console.error('VIRHE alustuksessa:', error);
    }
}

// Käynnistä initApp joko heti tai DOMContentLoadedin jälkeen
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
} else {
    initApp();
}