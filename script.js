// Données des recettes et du menu
let recipes = [];
let managedTags = null;
let activeTagFilter = new Set();

const MANAGED_TAGS_KEY = 'menuManagedTags';

function getManagedTags() {
    if (managedTags === null) {
        try {
            managedTags = JSON.parse(localStorage.getItem(MANAGED_TAGS_KEY) || '[]');
        } catch (e) {
            managedTags = [];
        }
        if (!Array.isArray(managedTags)) managedTags = [];
    }
    return managedTags;
}

function saveManagedTags() {
    localStorage.setItem(MANAGED_TAGS_KEY, JSON.stringify(managedTags));
    if (cloudReady) {
        saveData();
    }
}

// Fusionner les tags gérés locaux avec ceux du cloud (union, jamais de perte :
// un support qui n'a pas été utilisé depuis longtemps ne peut pas écraser les
// tags ajoutés ailleurs entre-temps ; l'ordre des tags du cloud fait foi)
function applyCloudManagedTags(data) {
    const cloudTags = Array.isArray(data.managedTags) ? data.managedTags.filter(t => typeof t === 'string' && t) : [];
    const localTags = getManagedTags();
    const merged = [...cloudTags];
    localTags.forEach(tag => {
        if (!merged.includes(tag)) merged.push(tag);
    });
    if (JSON.stringify(localTags) === JSON.stringify(merged)) return false;
    managedTags = merged;
    localStorage.setItem(MANAGED_TAGS_KEY, JSON.stringify(managedTags));
    return true;
}

function normalizeTag(tag) {
    return tag.trim().toLowerCase();
}

function addManagedTag(tag) {
    const normalized = normalizeTag(tag);
    if (!normalized) return false;
    const tags = getManagedTags();
    if (tags.includes(normalized)) return false;
    tags.push(normalized);
    saveManagedTags();
    return true;
}

function removeManagedTag(tag) {
    const tags = getManagedTags();
    const index = tags.indexOf(tag);
    if (index === -1) return;
    tags.splice(index, 1);
    saveManagedTags();
    renderSearchTagsRow();
    renderTagsManageModal();
}

function renderSearchTagsRow() {
    const container = document.getElementById('search-tags-list');
    if (!container) return;
    const tags = getManagedTags();
    container.innerHTML = '';
    tags.forEach(tag => {
        const chip = document.createElement('span');
        chip.className = 'search-tag-chip' + (activeTagFilter.has(tag) ? ' active' : '');
        chip.textContent = tag;
        chip.addEventListener('click', () => {
            if (activeTagFilter.has(tag)) {
                activeTagFilter.delete(tag);
            } else {
                activeTagFilter.add(tag);
            }
            renderSearchTagsRow();
            renderRecipes(!!window.currentSelectingDay, window.currentSelectingDay, window.currentSelectingMeal);
        });
        container.appendChild(chip);
        container.appendChild(document.createTextNode(' '));
    });
}

function renderTagsManageModal() {
    const list = document.getElementById('tags-manage-list');
    if (!list) return;
    const tags = getManagedTags();
    list.innerHTML = '';
    if (tags.length === 0) {
        const empty = document.createElement('div');
        empty.textContent = 'Aucun tag pour le moment.';
        list.appendChild(empty);
        return;
    }
    tags.forEach(tag => {
        const item = document.createElement('div');
        item.className = 'tags-manage-list-item';
        const label = document.createElement('span');
        label.textContent = tag;
        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'tags-manage-delete';
        deleteBtn.title = 'Supprimer ce tag';
        deleteBtn.textContent = '\u{1F5D1}\uFE0F';
        deleteBtn.addEventListener('click', () => removeManagedTag(tag));
        item.append(label, deleteBtn);
        list.appendChild(item);
    });
}
let menu = {};
let manualEntries = {};
let draggedRecipe = null;
let draggedMeal = null;

// Firebase
let db = null;
let firebaseApp = null;
let cloudReady = false;
let lastExportMonth = null;
let pendingOfflineChange = false;
let isSaving = false;

function setSyncStatus(text, title) {
    const el = document.getElementById('sync-status');
    if (el) {
        el.textContent = text;
        if (title) el.title = title;
    }
}

// Jours de la semaine
const DAYS_OF_WEEK = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];

// Initialisation
async function init() {
    ensureDayStructures();
    setupEventListeners();
    renderRecipes();
    renderDays();
    await loadData();
    setupDayRollover();
    setupAutoSync();
    
    // Enregistrer le service worker pour le mode hors ligne (PWA)
    if ('serviceWorker' in navigator) {
        let refreshing = false;
        // Quand un nouveau service worker prend le controle, recharger la page
        // pour que index.html/script.js de la nouvelle version soient charges
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (refreshing) return;
            refreshing = true;
            location.reload();
        });
        navigator.serviceWorker.register('./service-worker.js').then(reg => {
            // Appliquer immediatement une nouvelle version du service worker des qu'elle est detectee
            reg.addEventListener('updatefound', () => {
                const newWorker = reg.installing;
                if (newWorker) {
                    newWorker.addEventListener('statechange', () => {
                        if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                            newWorker.postMessage('SKIP_WAITING');
                        }
                    });
                }
            });
        }).catch(err => {
            console.warn('Service worker non enregistre :', err);
        });
    }
}

// Pousser automatiquement les modifications en attente vers le cloud au retour du reseau.
// Appelé par l'evenement 'online', le retour sur l'onglet (visibilitychange) et un check periodique.
let syncRetryInProgress = false;
async function syncPendingToCloud() {
    if (!navigator.onLine || syncRetryInProgress) return;
    const pending = localStorage.getItem('menuPendingSync') === 'true' || pendingOfflineChange;
    if (!pending && cloudReady) return;
    syncRetryInProgress = true;
    setSyncStatus('⏳ connexion...');
    try {
        if (cloudReady && db) {
            await saveData();
        } else {
            // Firebase pas encore initialise (chargement hors ligne) : repasser par loadData
            await loadData();
        }
    } catch (error) {
        console.warn('Sync auto échouée, nouvel essai plus tard :', error);
    } finally {
        syncRetryInProgress = false;
    }
}

function setupAutoSync() {
    window.addEventListener('online', syncPendingToCloud);
    window.addEventListener('offline', () => {
        setSyncStatus('⚠️ hors ligne', 'Hors ligne : données locales, synchronisation au retour du réseau');
    });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) syncPendingToCloud();
    });
    setInterval(syncPendingToCloud, 30000);
}

// Chargement des données : cloud (Firestore) + migration localStorage
async function loadData() {
    // 1. Charger d'abord le localStorage (affichage instantané)
    const savedRecipes = localStorage.getItem('menuRecipes');
    const savedMenu = localStorage.getItem('menuPlanning');
    const savedManualEntries = localStorage.getItem('menuManualEntries');
    
    if (savedRecipes) {
        recipes = JSON.parse(savedRecipes);
    }
    
    if (savedMenu) {
        menu = JSON.parse(savedMenu);
    }
    
    if (savedManualEntries) {
        manualEntries = JSON.parse(savedManualEntries);
    }
    
    // 2. Initialiser Firebase et charger les données du cloud
    if (!navigator.onLine) {
        setSyncStatus('⚠️ hors ligne', 'Hors ligne : données locales, synchronisation au retour du réseau');
        ensureDayStructures();
        if (purgeOldDays()) {
            await saveData();
        }
        renderRecipes();
        renderDays();
        return;
    }
    try {
        const { initializeApp } = await import('https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js');
        const { getFirestore, doc, getDoc, setDoc, onSnapshot } = await import('https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js');
        const { getAuth, signInAnonymously, onAuthStateChanged } = await import('https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js');
        
        const firebaseConfig = {
            apiKey: "AIzaSyAjPFcp1Zi1kXLmpxgTjjb5VxfANblpE5U",
            authDomain: "ma-cuisine-37ba4.firebaseapp.com",
            projectId: "ma-cuisine-37ba4",
            storageBucket: "ma-cuisine-37ba4.firebasestorage.app",
            messagingSenderId: "1018432867713",
            appId: "1:1018432867713:web:5e841368e50994fa72ac80"
        };
        
        const app = initializeApp(firebaseConfig);
        firebaseApp = app;
        db = getFirestore(app);
        
        const auth = getAuth(app);
        await signInAnonymously(auth);
        await new Promise((resolve) => {
            if (auth.currentUser) { resolve(); return; }
            onAuthStateChanged(auth, (user) => { if (user) resolve(); });
        });
        
        const docRef = doc(db, 'spaces', 'default');
        setSyncStatus('⏳ connexion...');
        const docSnap = await getDoc(docRef);
        
        const pendingFlag = localStorage.getItem('menuPendingSync') === 'true';
        
        const localRecipes = JSON.parse(savedRecipes || '[]');
        const cloudRecipeCount = (docSnap.data().recipes || []).length;
        const localMenuEntries = Object.values(JSON.parse(savedMenu || '{}')).filter(d => d && (d.dejeuner || d.diner)).length;
        const cloudHasData = cloudRecipeCount > 0;
        const localHasData = localRecipes.length > 0 || localMenuEntries > 0;
        
        if (docSnap.exists() && pendingFlag && !localHasData && cloudHasData) {
            // GARDE-FOU : le local est vide mais le cloud a des donnees - NE PAS ecraser le cloud
            console.warn('Sync en attente ignoree : local vide, cloud non vide');
            localStorage.setItem('menuPendingSync', 'false');
            const data = docSnap.data();
            if (data.recipes) recipes = data.recipes;
            if (data.menu) menu = data.menu;
            if (data.manualEntries) manualEntries = data.manualEntries;
            if (data.lastExportMonth) lastExportMonth = data.lastExportMonth;
            applyCloudManagedTags(data);
        } else if (docSnap.exists() && !pendingFlag) {
            // Le cloud a des données : elles font foi
            const data = docSnap.data();
            if (data.recipes) recipes = data.recipes;
            if (data.menu) menu = data.menu;
            if (data.manualEntries) manualEntries = data.manualEntries;
            if (data.lastExportMonth) lastExportMonth = data.lastExportMonth;
            applyCloudManagedTags(data);
        } else if (docSnap.exists() && pendingFlag) {
            // Des modifications hors ligne sont en attente : elles écrasent le cloud
            await setDoc(docRef, {
                recipes: recipes,
                menu: menu,
                manualEntries: manualEntries,
                lastExportMonth: lastExportMonth,
                managedTags: getManagedTags()
            });
            localStorage.setItem('menuPendingSync', 'false');
        } else if (savedRecipes || savedMenu || savedManualEntries) {
            // Première fois : migrer les données locales vers le cloud
            await setDoc(docRef, {
                recipes: recipes,
                menu: menu,
                manualEntries: manualEntries,
                managedTags: getManagedTags()
            });
        }
        
        cloudReady = true;
        
        // La liste des tags gérés locale peut être plus récente que celle du cloud
        // (tags créés avant la sync v51.002, jamais poussés) : la fusion locale/cloud
        // est déjà faite par applyCloudManagedTags, il faut maintenant pousser le
        // résultat pour que les autres supports le récupèrent.
        const cloudSnapAfterLoad = await getDoc(docRef);
        const cloudTagsAfterLoad = Array.isArray(cloudSnapAfterLoad.data()?.managedTags) ? cloudSnapAfterLoad.data().managedTags : [];
        if (JSON.stringify(getManagedTags()) !== JSON.stringify(cloudTagsAfterLoad)) {
            await saveData();
        }
        
        if (navigator.onLine) {
            retryMissingImages();
        }
        
        if (localStorage.getItem('menuPendingSync') === 'true') {
            // Des modifications hors ligne étaient en attente : les renvoyer maintenant
            await saveData();
        } else {
            setSyncStatus('☁️ synchronisé', 'Données synchronisées via Firebase');
        }
        
        // Synchronisation temps réel : mettre à jour si le cloud change
        onSnapshot(docRef, (snap) => {
            if (snap.exists() && !isSaving) {
                const data = snap.data();
                const currentData = JSON.stringify({ recipes, menu, manualEntries });
                const cloudData = JSON.stringify({ recipes: data.recipes || [], menu: data.menu || {}, manualEntries: data.manualEntries || {} });
                const tagsChanged = applyCloudManagedTags(data);
                if (tagsChanged) {
                    localStorage.setItem(MANAGED_TAGS_KEY, JSON.stringify(managedTags));
                    renderSearchTagsRow();
                    renderTagsManageModal();
                }
                if (currentData !== cloudData || tagsChanged) {
                        if (data.recipes) recipes = data.recipes;
                    if (data.menu) menu = data.menu;
                    if (data.manualEntries) manualEntries = data.manualEntries;
                    if (data.lastExportMonth) lastExportMonth = data.lastExportMonth;
                    // Persister aussi en local : sans cela, un repas recupere en temps reel
                    // etait perdu des qu'on actualisait la page hors ligne
                    localStorage.setItem('menuRecipes', JSON.stringify(recipes));
                    localStorage.setItem('menuPlanning', JSON.stringify(menu));
                    localStorage.setItem('menuManualEntries', JSON.stringify(manualEntries));
                    ensureDayStructures();
                    renderRecipes();
                    renderDays();
                }
            }
        });
        
        // Garder une copie locale des donnees cloud (indispensable pour le mode hors ligne)
        localStorage.setItem('menuRecipes', JSON.stringify(recipes));
        localStorage.setItem('menuPlanning', JSON.stringify(menu));
        localStorage.setItem('menuManualEntries', JSON.stringify(manualEntries));
        
        renderRecipes();
        renderDays();
        checkMonthlyExport();
    } catch (error) {
        console.warn('Cloud indisponible, utilisation du mode local :', error);
        setSyncStatus('⚠️ hors ligne', 'Hors ligne : données locales, synchronisation au retour du réseau');
    }
    
    // Initialiser les structures si vide
    ensureDayStructures();
    
    // Purger les jours révolus de plus de 4 semaines
    if (purgeOldDays()) {
        await saveData();
    }
}

// Clé de date en heure locale (évite le décalage UTC autour de minuit)
function toLocalDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function ensureDayStructures() {
    const today = new Date();
    const daysToShow = getDaysToShow(today);
    daysToShow.forEach(dayInfo => {
        if (!menu[dayInfo.dateKey]) {
            menu[dayInfo.dateKey] = { dejeuner: null, diner: null };
        }
        if (!manualEntries[dayInfo.dateKey]) {
            manualEntries[dayInfo.dateKey] = { dejeuner: '', diner: '', autre: '' };
        }
    });
}

function setupDayRollover() {
    let lastRolloverDate = new Date().toDateString();

    const checkDayRollover = () => {
        const today = new Date().toDateString();
        if (today !== lastRolloverDate) {
            lastRolloverDate = today;
            ensureDayStructures();
            if (purgeOldDays()) {
                saveData();
            }
            renderDays();
        }
    };

    setInterval(checkDayRollover, 60000);
    document.addEventListener('visibilitychange', checkDayRollover);
    window.addEventListener('focus', checkDayRollover);
}

function purgeOldDays(maxAgeDays = 28) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - maxAgeDays);
    const cutoffKey = toLocalDateKey(cutoff);
    let removed = false;
    [menu, manualEntries].forEach(store => {
        Object.keys(store).forEach(key => {
            if (/^\d{4}-\d{2}-\d{2}$/.test(key) && key < cutoffKey) {
                delete store[key];
                removed = true;
            }
        });
    });
    return removed;
}

// Obtenir les 8 jours à afficher (aujourd'hui + 7 suivants)
function getDaysToShow(today) {
    const days = [];
    
    for (let i = 0; i < 8; i++) {
        const date = new Date(today);
        date.setDate(today.getDate() + i);
        const dateKey = toLocalDateKey(date);
        days.push({
            dateKey: dateKey,
            dayName: DAYS_OF_WEEK[date.getDay()]
        });
    }
    
    return days;
}

// Obtenir le nom du jour avec date
function getDayLabel(date) {
    const options = { weekday: 'long', day: 'numeric', month: 'short' };
    return date.toLocaleDateString('fr-FR', options);
}

// Exporter les recettes en fichier texte
function exportRecipesToFile() {
    const lines = [];
    lines.push('Mes recettes - Ma Cuisine');
    lines.push('Export du ' + new Date().toLocaleDateString('fr-FR'));
    const exportedManagedTags = getManagedTags();
    if (exportedManagedTags.length > 0) {
        lines.push('ListeTags: ' + exportedManagedTags.join(', '));
    }
    lines.push('');
    
    const sorted = [...recipes].sort((a, b) => a.name.localeCompare(b.name, 'fr'));
    sorted.forEach(recipe => {
        lines.push('=== ' + recipe.name + ' ===');
        if (recipe.url) {
            lines.push('Lien: ' + recipe.url);
        }
        if (recipe.servings) {
            lines.push('Pour: ' + recipe.servings);
        }
        if (recipe.ingredients && recipe.ingredients.length > 0) {
            lines.push('Ingredients: ' + recipe.ingredients.join(' | '));
        }
        if (recipe.steps) {
            lines.push('Recette: ' + recipe.steps.replace(/\r?\n/g, '\\n'));
        }
        if (recipe.imageUrl) {
            lines.push('Image: ' + recipe.imageUrl);
        }
        if (recipe.text) {
            lines.push('Notes: ' + recipe.text);
        }
        if (recipe.tags && recipe.tags.length > 0) {
            lines.push('Tags: ' + recipe.tags.join(', '));
        }
        if (recipe.category) {
            lines.push('Categorie: ' + recipe.category);
        }
        if (recipe.modified) {
            lines.push('Modifiee: oui');
        }
        if (recipe.lastModified) {
            lines.push('Modifie: ' + recipe.lastModified);
        }
        lines.push('');
    });
    
    const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mes-recettes-' + new Date().toISOString().split('T')[0] + '.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    
    lastExportMonth = new Date().toISOString().slice(0, 7);
    saveData();
}

// Importer des recettes depuis un fichier texte d'export (format : === Nom === / Lien: ... / Notes: ...)
function importRecipesFromFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
        const text = reader.result;
        const imported = [];
        let importedManagedTags = [];
        let current = null;
        
        // Nettoyer les notes a la fermeture d'une recette :
        // retirer les sauts de ligne de fin (separateurs entre recettes)
        // et réduire les suites de lignes vides à une seule ligne vide
        const finalizeRecipe = r => {
            if (r.text) {
                r.text = r.text.replace(/\n{3,}/g, '\n\n').replace(/[\n\s]+$/, '');
                if (!r.text) r.text = null;
            }
            return r;
        };
        
        text.split(/\r?\n/).forEach(line => {
            const managedTagsMatch = line.match(/^ListeTags: (.*)$/);
            if (managedTagsMatch && !current) {
                importedManagedTags = managedTagsMatch[1].split(',').map(t => normalizeTag(t)).filter(t => t);
                return;
            }
            const nameMatch = line.match(/^=== (.+) ===$/);
            if (nameMatch) {
                if (current && current.name) imported.push(finalizeRecipe(current));
                current = { name: nameMatch[1].trim(), url: null, servings: null, ingredients: [], text: null, steps: null, imageUrl: null, tags: [], category: null, modified: null, lastModified: null };
                return;
            }
            if (current) {
                const linkMatch = line.match(/^Lien: (.*)$/);
                const servingsMatch = line.match(/^Pour: (.*)$/);
                const ingredientsMatch = line.match(/^Ingredients: (.*)$/);
                const stepsMatch = line.match(/^Recette: (.*)$/);
                const notesMatch = line.match(/^Notes: (.*)$/);
                const imageMatch = line.match(/^Image: (.*)$/);
                const tagsMatch = line.match(/^Tags: (.*)$/);
                const catMatch = line.match(/^Categorie: (.*)$/);
                const modifiedMatch = line.match(/^Modifiee: (.*)$/);
                const modMatch = line.match(/^Modifie: (.*)$/);
                if (linkMatch) {
                    current.url = linkMatch[1].trim() || null;
                } else if (servingsMatch) {
                    current.servings = servingsMatch[1].trim() || null;
                } else if (ingredientsMatch) {
                    current.ingredients = ingredientsMatch[1].split('|').map(i => i.trim()).filter(i => i);
                } else if (stepsMatch) {
                    current.steps = stepsMatch[1].trim().replace(/\\n/g, '\n') || null;
                } else if (imageMatch) {
                    current.imageUrl = imageMatch[1].trim() || null;
                } else if (tagsMatch) {
                    current.tags = tagsMatch[1].split(',').map(t => t.trim()).filter(t => t);
                } else if (catMatch) {
                    current.category = catMatch[1].trim() || null;
                } else if (modifiedMatch) {
                    current.modified = modifiedMatch[1].trim().toLowerCase() === 'oui';
                } else if (modMatch) {
                    current.lastModified = modMatch[1].trim() || null;
                } else if (notesMatch) {
                    // Decoder aussi les sauts de ligne litteraux \n (fichiers exportes par la v33.011)
                    current.text = notesMatch[1].trim().replace(/\\n/g, '\n') || null;
                } else {
                    // Suite des notes : ligne sans prefixe reconnu apres une ligne Notes:
                    // les lignes vides sont des sauts de paragraphe : les conserver
                    if (current.text) {
                        current.text += line.trim() === '' ? '\n' : '\n' + line;
                    }
                }
            }
        });
        if (current && current.name) imported.push(finalizeRecipe(current));
        
        if (imported.length === 0) {
            alert('Aucune recette trouv\u00e9e dans ce fichier. V\u00e9rifiez qu\u2019il s\u2019agit d\u2019un export "mes-recettes-....txt".');
            return;
        }
        
        // Liste des tags gérés : fusionner celle de l'export avec l'existante (l'import enrichit, ne vide jamais)
        if (importedManagedTags.length > 0) {
            const tags = getManagedTags();
            let tagsAdded = 0;
            importedManagedTags.forEach(tag => {
                const normalized = normalizeTag(tag);
                if (normalized && !tags.includes(normalized)) {
                    tags.push(normalized);
                    tagsAdded++;
                }
            });
            if (tagsAdded > 0) {
                saveManagedTags();
                renderSearchTagsRow();
            }
        }
        
        // Seuls les tags de la liste gérée (après fusion) comptent : filtrer ceux des recettes importées
        const validTags = new Set(getManagedTags());
        const filterRecipeTags = tags => (tags || []).map(t => t.toLowerCase()).filter(t => validTags.has(t));
        imported.forEach(r => {
            if (r.tags && r.tags.length > 0) r.tags = filterRecipeTags(r.tags);
        });
        
        let added = 0;
        let updated = 0;
        let skipped = 0;
        imported.forEach(r => {
            const existing = recipes.find(e => e.name.toLowerCase() === r.name.toLowerCase());
            if (existing) {
                // Tag invisible de derniere modification : si la version importee est plus recente,
                // elle remplace integralement la recette existante (supprime le risque de doublon)
                const importedNewer = r.lastModified && (!existing.lastModified || r.lastModified > existing.lastModified);
                if (importedNewer) {
                    existing.url = r.url;
                    existing.modified = r.modified === true;
                    existing.servings = r.servings || null;
                    existing.ingredients = r.ingredients;
                    existing.text = r.text;
                    existing.steps = r.steps || null;
                    existing.imageUrl = r.imageUrl || existing.imageUrl;
                    existing.category = r.category;
                    if (r.tags && r.tags.length > 0) existing.tags = r.tags;
                    existing.lastModified = r.lastModified;
                    updated++;
                    return;
                }
                // Sinon : mettre a jour les champs manquants de la recette existante (ex. image apres re-import)
                if (!existing.lastModified && r.lastModified) {
                    existing.lastModified = r.lastModified;
                    updated++;
                }
                if (!existing.imageUrl && r.imageUrl) {
                    existing.imageUrl = r.imageUrl;
                    updated++;
                }
                if (!existing.url && r.url) {
                    existing.url = r.url;
                    updated++;
                }
                if (r.modified === true && !existing.modified) {
                    existing.modified = true;
                    updated++;
                }
                if (!existing.servings && r.servings) {
                    existing.servings = r.servings;
                    updated++;
                }
                if (!existing.ingredients && r.ingredients && r.ingredients.length > 0) {
                    existing.ingredients = r.ingredients;
                    updated++;
                }
                if (!existing.steps && r.steps) {
                    existing.steps = r.steps;
                    updated++;
                }
                if (r.text) {
                    if (!existing.text) {
                        existing.text = r.text;
                        updated++;
                    } else if (r.text.length > existing.text.length) {
                        // Notes importees plus completes (ex. restauration de notes tronquees) : remplacer
                        existing.text = r.text;
                        updated++;
                    }
                }
                if (r.tags && r.tags.length > 0 && (!existing.tags || existing.tags.length === 0)) {
                    existing.tags = r.tags;
                    updated++;
                }
                if (!existing.category && r.category) {
                    existing.category = r.category;
                    updated++;
                }
            } else {
                recipes.push({
                    id: Date.now().toString() + '-' + Math.random().toString(36).slice(2, 8),
                    name: r.name,
                    url: r.url,
                    modified: r.modified === true,
                    servings: r.servings || null,
                    ingredients: r.ingredients || [],
                    text: r.text,
                    steps: r.steps || null,
                    imageUrl: r.imageUrl,
                    category: r.category,
                    tags: r.tags || [],
                    createdAt: new Date().toISOString(),
                    lastModified: r.lastModified || new Date().toISOString()
                });
                added++;
            }
        });
        
        saveData();
        renderRecipes();
        alert(added + ' recette(s) import\u00e9e(s), ' + updated + ' champ(s) compl\u00e9t\u00e9(s) sur des recettes existantes.');
    };
    reader.readAsText(file);
}

// Proposer l'export automatique une fois par mois
function checkMonthlyExport() {
    const currentMonth = new Date().toISOString().slice(0, 7);
    if (window.innerWidth > 1024 && lastExportMonth !== currentMonth && recipes.length > 0) {
        if (confirm("C'est le moment de faire votre sauvegarde mensuelle !\n\nVoulez-vous télécharger vos recettes en fichier texte ?")) {
            exportRecipesToFile();
        } else {
            lastExportMonth = currentMonth;
            saveData();
        }
    }
}

// Sauvegarde des données dans localStorage
async function saveData() {
    // Toujours garder une copie locale (cache + file d'attente hors ligne)
    localStorage.setItem('menuRecipes', JSON.stringify(recipes));
    localStorage.setItem('menuPlanning', JSON.stringify(menu));
    localStorage.setItem('menuManualEntries', JSON.stringify(manualEntries));
    
    if (cloudReady && db) {
        try {
            const { doc, setDoc } = await import('https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js');
            isSaving = true;
            await setDoc(doc(db, 'spaces', 'default'), {
                recipes: recipes,
                menu: menu,
                manualEntries: manualEntries,
                lastExportMonth: lastExportMonth,
                managedTags: getManagedTags()
            });
            isSaving = false;
            localStorage.setItem('menuPendingSync', 'false');
            pendingOfflineChange = false;
            setSyncStatus('☁️ synchronisé', 'Données synchronisées via Firebase');
        } catch (error) {
            // Cloud inaccessible : garder la modification en attente
            pendingOfflineChange = true;
            localStorage.setItem('menuPendingSync', 'true');
            setSyncStatus('📴 en attente', 'Hors connexion : modification enregistrée localement, envoi au retour du réseau');
        }
    } else {
        pendingOfflineChange = true;
        localStorage.setItem('menuPendingSync', 'true');
        setSyncStatus('📴 en attente', 'Hors connexion : modification enregistrée localement, envoi au retour du réseau');
    }
}

// Configuration des écouteurs d'événements
function setupEventListeners() {
    // Navigation par onglets sur mobile : par défaut, seule la vue active est visible
    if (window.innerWidth <= 1024) {
        const activeTab = document.querySelector('.mobile-tab.active');
        const activeName = activeTab ? activeTab.dataset.tab : 'menu';
        document.querySelectorAll('[data-section]').forEach(section => {
            section.classList.toggle('hidden-tab', section.dataset.section !== activeName);
        });
    }

    setupMobileTabs();

    // Apercu decompose des ingredients : se rafraichir a chaque saisie dans le textarea
    const ingredientsTextarea = document.getElementById('recipe-ingredients');
    if (ingredientsTextarea) {
        ingredientsTextarea.addEventListener('input', renderIngredientsPreview);
    }
}

function getMobileTabs() {
    return Array.from(document.querySelectorAll('.mobile-tab'));
}

function getSwipeSections() {
    return Array.from(document.querySelectorAll('[data-section]'));
}

let menuScrollPosition = 0;

function switchToTab(tabName) {
    const tabs = getMobileTabs();
    const target = tabs.find(t => t.dataset.tab === tabName);
    if (!target) return;
    const activeTab = tabs.find(t => t.classList.contains('active'));
    const leavingMenu = activeTab && activeTab.dataset.tab === 'menu' && tabName !== 'menu';
    // Sur telephone, mémoriser la position du scroll du Menu avant de le quitter
    if (leavingMenu && window.innerWidth <= 1024) {
        menuScrollPosition = window.scrollY;
    }
    tabs.forEach(t => t.classList.remove('active'));
    target.classList.add('active');
    getSwipeSections().forEach(section => {
        section.classList.toggle('hidden-tab', section.dataset.section !== tabName);
    });
    // Restaurer la position du scroll du Menu (le retour depuis Recettes laissait la page tout en bas)
    if (tabName === 'menu' && window.innerWidth <= 1024) {
        requestAnimationFrame(() => {
            window.scrollTo({ top: menuScrollPosition });
        });
    }
}

function isSwipeTargetValid(target) {
    return !(target.closest('.modal') || target.closest('input') || target.closest('textarea') || target.closest('select'));
}

function setupMobileTabs() {
    document.querySelectorAll('.mobile-tab').forEach(tab => {
        tab.addEventListener('click', () => switchToTab(tab.dataset.tab));
    });

    if (window.innerWidth > 1024) return;

    let touchStartX = null;
    let touchStartY = null;
    let swipeCandidate = false;
    let swipeSections = [];
    let swipeDir = 0;
    let swipeEngaged = false;

    const MAX_DRAG_RATIO = 1.5;
    const MIN_COMMIT_DX = 60;
    const MAX_RESET_DX = 9999;

    document.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        if (!isSwipeTargetValid(e.target)) return;
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        swipeCandidate = false;
        swipeEngaged = false;
        const tabs = getMobileTabs();
        const activeIndex = tabs.findIndex(t => t.classList.contains('active'));
        if (activeIndex === -1) return;
        const leftIndex = activeIndex - 1;
        const rightIndex = activeIndex + 1;
        const leftSection = leftIndex >= 0 ? getSwipeSections().find(s => s.dataset.section === tabs[leftIndex].dataset.tab) : null;
        const rightSection = rightIndex < tabs.length ? getSwipeSections().find(s => s.dataset.section === tabs[rightIndex].dataset.tab) : null;
        swipeSections = [getSwipeSections().find(s => s.dataset.section === tabs[activeIndex].dataset.tab), leftSection, rightSection];
        swipeDir = 0;
    }, { passive: true });

    document.addEventListener('touchmove', (e) => {
        if (touchStartX === null) return;
        const touch = e.touches[0];
        const dx = touch.clientX - touchStartX;
        const dy = touch.clientY - touchStartY;

        if (!swipeEngaged) {
            if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy) * MAX_DRAG_RATIO) return;
            swipeEngaged = true;
            const tabs = getMobileTabs();
            const activeIndex = tabs.findIndex(t => t.classList.contains('active'));
            if (dx < 0 && activeIndex < tabs.length - 1) swipeDir = 1;
            else if (dx > 0 && activeIndex > 0) swipeDir = -1;
            else swipeDir = 0;
            if (swipeDir !== 0) {
                const current = swipeSections[0];
                const incoming = swipeDir > 0 ? swipeSections[2] : swipeSections[1];
                if (current && incoming) {
                    incoming.classList.remove('hidden-tab');
                    incoming.style.transition = 'none';
                    current.style.transition = 'none';
                    incoming.classList.add('swipe-incoming');
                }
            }
        }

        if (swipeDir === 0) return;

        const w = window.innerWidth;
        const clampedDx = Math.max(-w, Math.min(w, dx));
        const progress = Math.min(1, Math.abs(clampedDx) / w);
        const current = swipeSections[0];
        const incoming = swipeDir > 0 ? swipeSections[2] : swipeSections[1];
        if (!current || !incoming) return;

        current.style.transform = `translateX(${clampedDx * 0.85}px)`;
        current.style.opacity = String(1 - progress * 0.4);
        const incomingOffset = swipeDir > 0 ? w - clampedDx * 0.85 : -w - clampedDx * 0.85;
        incoming.style.transform = `translateX(${incomingOffset}px)`;
        incoming.style.opacity = String(0.3 + progress * 0.7);
    }, { passive: true });

    document.addEventListener('touchend', (e) => {
        if (touchStartX === null) return;
        const touch = e.changedTouches[0];
        const dx = touch.clientX - touchStartX;
        const dy = touchStartY === null ? 0 : touch.clientY - touchStartY;
        touchStartX = null;
        touchStartY = null;

        const current = swipeSections[0] || null;
        const incoming = (swipeDir > 0 ? swipeSections[2] : swipeSections[1]) || null;

        const cleanup = (commit) => {
            if (current) {
                current.style.transition = '';
                current.style.transform = '';
                current.style.opacity = '';
            }
            if (incoming) {
                incoming.style.transition = '';
                incoming.style.transform = '';
                incoming.style.opacity = '';
                incoming.classList.remove('swipe-incoming');
                if (!commit) incoming.classList.add('hidden-tab');
            }
            swipeSections = [];
            swipeDir = 0;
            swipeEngaged = false;
        };

        if (!swipeEngaged) {
            const horizontalDominant = Math.abs(dy) === 0 || Math.abs(dx) >= Math.abs(dy) * MAX_DRAG_RATIO;
            if (Math.abs(dx) >= MIN_COMMIT_DX && horizontalDominant) {
                const tabs = getMobileTabs();
                const activeIndex = tabs.findIndex(t => t.classList.contains('active'));
                const nextIndex = dx < 0 ? activeIndex + 1 : activeIndex - 1;
                if (nextIndex >= 0 && nextIndex < tabs.length && isSwipeTargetValid(e.target)) {
                    switchToTab(tabs[nextIndex].dataset.tab);
                }
            }
            return;
        }

        if (swipeDir === 0 || !current || !incoming) {
            cleanup(false);
            return;
        }

        const commitSameDir = swipeDir > 0 ? dx < 0 : dx > 0;
        const commit = commitSameDir && Math.abs(dx) >= Math.min(MIN_COMMIT_DX, window.innerWidth * 0.25);
        if (commit) {
            switchToTab(incoming.dataset.section);
            cleanup(true);
        } else {
            incoming.style.transition = '';
            current.style.transition = '';
            requestAnimationFrame(() => {
                incoming.style.transform = 'translateX(0)';
                incoming.style.opacity = '1';
                current.style.transform = 'translateX(0)';
                current.style.opacity = '1';
            });
            setTimeout(() => cleanup(false), 250);
        }
    }, { passive: true });
}

// Retour du réseau : renvoyer les modifications en attente
    window.addEventListener('online', () => {
        if (cloudReady && db) {
            if (pendingOfflineChange) {
                saveData();
            }
            retryMissingImages();
        }
    });
    
    // Bouton ajouter une recette
    const addRecipeBtn = document.getElementById('add-recipe-btn');
    if (addRecipeBtn) {
        addRecipeBtn.addEventListener('click', () => {
            showRecipeModal(null);
        });
    }
    
    const exportRecipesBtn = document.getElementById('export-recipes-btn');
    if (exportRecipesBtn) {
        exportRecipesBtn.addEventListener('click', exportRecipesToFile);
    }
    
    const importRecipesBtn = document.getElementById('import-recipes-btn');
    const importRecipesInput = document.getElementById('import-recipes-input');
    if (importRecipesBtn && importRecipesInput) {
        importRecipesBtn.addEventListener('click', () => importRecipesInput.click());
        importRecipesInput.addEventListener('change', () => {
            if (importRecipesInput.files && importRecipesInput.files[0]) {
                importRecipesFromFile(importRecipesInput.files[0]);
                importRecipesInput.value = '';
            }
        });
    }

    // Recherche et filtre des recettes
    // En mode selection ("Ajouter pour le"), conserver le contexte jour/repas,
    // sinon renderRecipes() sans arguments sortait du mode selection et l'ajout echouait
    const recipeSearch = document.getElementById('recipe-search');
    const recipeSearchClear = document.getElementById('recipe-search-clear');
    if (recipeSearch) {
        const updateSearchClearBtn = () => {
            if (recipeSearchClear) {
                recipeSearchClear.classList.toggle('visible', recipeSearch.value.length > 0);
            }
        };
        recipeSearch.addEventListener('input', () => {
            updateSearchClearBtn();
            renderRecipes(!!window.currentSelectingDay, window.currentSelectingDay, window.currentSelectingMeal);
        });
        if (recipeSearchClear) {
            recipeSearchClear.addEventListener('click', () => {
                recipeSearch.value = '';
                updateSearchClearBtn();
                recipeSearch.focus();
                renderRecipes(!!window.currentSelectingDay, window.currentSelectingDay, window.currentSelectingMeal);
            });
        }
        updateSearchClearBtn();
    }

    // Tags : ligne sous la recherche + modal de gestion
    const searchTagsAdd = document.getElementById('search-tags-add');
    const tagsManageModal = document.getElementById('tags-manage-modal');
    if (searchTagsAdd && tagsManageModal) {
        searchTagsAdd.addEventListener('click', () => {
            renderTagsManageModal();
            tagsManageModal.classList.add('active');
        });
        const tagsManageClose = document.getElementById('tags-manage-close-btn');
        if (tagsManageClose) {
            tagsManageClose.addEventListener('click', () => closeModal(tagsManageModal));
        }
        const tagsManageAddBtn = document.getElementById('tags-manage-add-btn');
        const tagsManageNew = document.getElementById('tags-manage-new');
        const submitNewTag = () => {
            if (!tagsManageNew) return;
            if (addManagedTag(tagsManageNew.value)) {
                tagsManageNew.value = '';
                renderSearchTagsRow();
                renderTagsManageModal();
            }
        };
        if (tagsManageAddBtn) {
            tagsManageAddBtn.addEventListener('click', submitNewTag);
        }
        if (tagsManageNew) {
            tagsManageNew.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    submitNewTag();
                }
            });
        }
    }
    renderSearchTagsRow();

    // Modal
    document.querySelectorAll('.btn-close').forEach(btn => {
        btn.addEventListener('click', () => {
            const modal = btn.closest('.modal');
            closeModal(modal);
        });
    });

    document.querySelectorAll('.modal').forEach(modal => {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                closeModal(modal);
            }
        });
    });

    // Formulaire recette
    const recipeForm = document.getElementById('recipe-form');
    if (recipeForm) {
        recipeForm.addEventListener('submit', handleRecipeForm);
    }
    
    
    const cancelBtn = document.getElementById('cancel-btn');
    if (cancelBtn) {
        cancelBtn.addEventListener('click', () => {
            closeModal(document.getElementById('recipe-modal'));
        });
    }

    // Bouton fermer la vue recette
    const closeViewBtn = document.querySelector('.btn-close-view');
    if (closeViewBtn) {
        closeViewBtn.addEventListener('click', () => {
            closeModal(document.getElementById('view-recipe-modal'));
        });
    }

    // Extraction IA depuis l'URL
    const extractBtn = document.getElementById('extract-recipe-btn');
    if (extractBtn) {
        extractBtn.addEventListener('click', extractRecipeFromUrl);
    }

    // Liste de courses
    const shoppingListBtn = document.getElementById('shopping-list-btn');
    if (shoppingListBtn) {
        shoppingListBtn.addEventListener('click', () => {
            openShoppingListModal();
        });
    }
    const shoppingListCloseBtn = document.getElementById('shopping-list-close-btn');
    if (shoppingListCloseBtn) {
        shoppingListCloseBtn.addEventListener('click', () => {
            closeModal(document.getElementById('shopping-list-modal'));
        });
    }
    
    // Bouton Modifier : passer du popup de lecture au popup de modification
    const editFromViewBtn = document.getElementById('edit-from-view-btn');
    if (editFromViewBtn) {
        editFromViewBtn.addEventListener('click', () => {
            const recipeId = window.currentViewedRecipeId;
            closeModal(document.getElementById('view-recipe-modal'));
            if (recipeId) {
                showRecipeModal(recipeId);
            }
        });
    }

    // Switch Mode Cuisine : garder l'écran allumé via Wake Lock
    const cookingModeSwitch = document.getElementById('cooking-mode-switch');
    if (cookingModeSwitch) {
        cookingModeSwitch.addEventListener('change', () => {
            setCookingMode(cookingModeSwitch.checked);
        });
    }
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && cookingModeActive && !wakeLockSentinel) {
            acquireWakeLock();
        }
    });
    window.addEventListener('pagehide', () => {
        if (wakeLockSentinel) wakeLockSentinel.release();
    });

    // Bouton "retour" système (téléphone/tablette) : ne pas quitter l'app,
    // fermer la modal ouverte sinon repasser à l'onglet Recettes
    const mobileTabsQuery = window.matchMedia('(max-width: 1024px)');
    if (mobileTabsQuery.matches) {
        history.pushState({ maCuisine: true }, '', window.location.href);
    }
    window.addEventListener('popstate', () => {
        if (!mobileTabsQuery.matches) return;
        const openModal = document.querySelector('.modal.active');
        if (openModal) {
            closeModal(openModal);
        } else {
            const activeTab = document.querySelector('.mobile-tab.active');
            if (activeTab && activeTab.dataset.tab !== 'recipes') {
                switchToTab('recipes');
            }
        }
        history.pushState({ maCuisine: true }, '', window.location.href);
    });

// Permettre le drop
function allowDrop(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    
    // Ajouter la classe drag-over à l'élément cible
    const target = ev.target.closest('.meal-box, .day-card, .recipes-grid');
    if (target) {
        target.classList.add('drag-over');
    }
}

// Quitter la zone de drop
function dragLeave(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    
    // Retirer la classe drag-over
    document.querySelectorAll('.meal-box, .day-card, .recipes-grid').forEach(el => {
        el.classList.remove('drag-over');
    });
}

// Gérer le drop d'une recette sur un repas
function dropRecipe(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    
    // Retirer toutes les classes drag-over
    document.querySelectorAll('.meal-box, .day-card, .recipes-grid').forEach(el => {
        el.classList.remove('drag-over');
    });
    
    // Récupérer les données du drag
    const recipeId = ev.dataTransfer.getData('text/plain');
    
    if (!recipeId) return;
    
    const recipe = recipes.find(r => r.id === recipeId);
    if (!recipe) return;
    
    // Trouver la cible (meal-box ou day-card)
    let target = ev.target.closest('.meal-box');
    
    if (target) {
        const day = target.dataset.day;
        const meal = target.dataset.meal;
        
        // Assigner la recette à ce repas
        manualEntries[day][meal] = recipe.name;
        menu[day][meal] = recipeId;
        
        saveData();
        renderDays();
        renderRecipes();
    }
    
    // Réinitialiser
    draggedRecipe = null;
    hideDragIndicator();
}

// Gérer le drop d'un repas sur un autre repas (réorganisation)
function dropMeal(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    
    // Retirer toutes les classes drag-over
    document.querySelectorAll('.meal-box, .day-card').forEach(el => {
        el.classList.remove('drag-over');
    });
    
    // Récupérer les données du drag
    const data = ev.dataTransfer.getData('text/plain');
    const [sourceDay, sourceMeal] = data.split('|');
    
    if (!sourceDay || !sourceMeal) return;
    
    // Trouver la cible
    const target = ev.target.closest('.meal-box');
    
    if (target) {
        const targetDay = target.dataset.day;
        const targetMeal = target.dataset.meal;
        
        // Écraser la cible avec le repas source (pas d'échange)
        manualEntries[targetDay][targetMeal] = manualEntries[sourceDay][sourceMeal];
        menu[targetDay][targetMeal] = menu[sourceDay][sourceMeal];
        
        // Vider la source
        manualEntries[sourceDay][sourceMeal] = '';
        menu[sourceDay][sourceMeal] = null;
        
        saveData();
        renderDays();
    }
    
    // Réinitialiser
    draggedMeal = null;
    hideDragIndicator();
}

// Afficher l'indicateur de drag
function showDragIndicator() {
    const indicator = document.getElementById('drag-indicator');
    if (indicator) {
        indicator.classList.add('active');
    }
}

// Cacher l'indicateur de drag
function hideDragIndicator() {
    const indicator = document.getElementById('drag-indicator');
    if (indicator) {
        indicator.classList.remove('active');
    }
}

// Commencer le drag d'une recette
function startRecipeDrag(ev, recipeId) {
    draggedRecipe = recipeId;
    ev.dataTransfer.setData('text/plain', recipeId);
    ev.dataTransfer.effectAllowed = 'copy';
    
    // Ajouter la classe dragging
    ev.target.classList.add('dragging');
    
    // Afficher l'indicateur après un délai
    setTimeout(showDragIndicator, 300);
}

// Fin du drag d'une recette
function endRecipeDrag(ev) {
    ev.target.classList.remove('dragging');
    draggedRecipe = null;
    hideDragIndicator();
}

// Commencer le drag d'un repas
function isDragEnabled() {
    return window.innerWidth > 768;
}

function startMealDrag(ev, day, meal) {
    draggedMeal = { day, meal };
    ev.dataTransfer.setData('text/plain', `${day}|${meal}`);
    ev.dataTransfer.effectAllowed = 'move';
    
    // Ajouter la classe dragging
    ev.target.classList.add('dragging');
    
    // Afficher l'indicateur
    setTimeout(showDragIndicator, 300);
}

// Fin du drag d'un repas
function endMealDrag(ev) {
    ev.target.classList.remove('dragging');
    draggedMeal = null;
    hideDragIndicator();
}

// Afficher la modal de sélection de recette pour un jour/repas
function showRecipeSelectionForMeal(day, meal) {
    window.currentSelectingDay = day;
    window.currentSelectingMeal = meal;
    
    renderRecipes(true, day, meal);
    enterSelectionModeUI(day, meal);
    switchToTab('recipes');
    
    document.querySelector('.recipes-section').scrollIntoView({ behavior: 'smooth' });
}

// Mettre l'en-tête de l'onglet Recettes en mode sélection d'une recette pour un repas
function enterSelectionModeUI(day, meal) {
    const header = document.querySelector('.recipes-header');
    if (!header.dataset.normalHtml) {
        header.dataset.normalHtml = header.innerHTML;
    }
    
    const options = getDaysToShow(new Date()).map(dayInfo => {
        const date = new Date(`${dayInfo.dateKey}T12:00:00`);
        const dayNum = date.getDate();
        return `
            <option value="${dayInfo.dateKey}|dejeuner" ${day === dayInfo.dateKey && meal === 'dejeuner' ? 'selected' : ''}>${dayInfo.dayName} ${dayNum} midi</option>
            <option value="${dayInfo.dateKey}|diner" ${day === dayInfo.dateKey && meal === 'diner' ? 'selected' : ''}>${dayInfo.dayName} ${dayNum} soir</option>
        `;
    }).join('');
    
    header.innerHTML = `
        <h2>Ajouter pour le</h2>
        <select id="meal-select" class="btn btn-secondary" title="Jour et repas pour lesquels ajouter la recette">${options}</select>
        <div class="header-spacer"></div>
        <button type="button" id="cancel-selection-btn" class="btn btn-secondary">Annuler</button>
    `;
    
    header.classList.add('selection-mode');
    
    document.getElementById('meal-select').addEventListener('change', (e) => {
        const [selectedDay, selectedMeal] = e.target.value.split('|');
        window.currentSelectingDay = selectedDay;
        window.currentSelectingMeal = selectedMeal;
        renderRecipes(true, selectedDay, selectedMeal);
    });
    
    document.getElementById('cancel-selection-btn').addEventListener('click', exitSelectionMode);
}

// Restaurer l'en-tête normal de l'onglet Recettes
function exitSelectionMode() {
    const header = document.querySelector('.recipes-header');
    header.classList.remove('selection-mode');
    if (header.dataset.normalHtml) {
        header.innerHTML = header.dataset.normalHtml;
        delete header.dataset.normalHtml;
    }
    
    delete window.currentSelectingDay;
    delete window.currentSelectingMeal;
    
    attachHeaderButtons();
    
    renderRecipes();
}

// Brancher les boutons de l'en-tête Recettes (appelé à l'init et après restauration du mode sélection)
function attachHeaderButtons() {
    const addBtn = document.getElementById('add-recipe-btn');
    if (addBtn) addBtn.addEventListener('click', () => showRecipeModal(null));
    
    const exportBtn = document.getElementById('export-recipes-btn');
    if (exportBtn) exportBtn.addEventListener('click', exportRecipesToFile);
    
    const importBtn = document.getElementById('import-recipes-btn');
    const importInput = document.getElementById('import-recipes-input');
    if (importBtn && importInput) {
        importBtn.addEventListener('click', () => importInput.click());
        importInput.addEventListener('change', () => {
            if (importInput.files && importInput.files[0]) {
                importRecipesFromFile(importInput.files[0]);
                importInput.value = '';
            }
        });
    }
}

// Sélectionner une recette pour un jour/repas
function selectRecipeForMenu(recipeId, day, meal) {
    const recipe = recipes.find(r => r.id === recipeId);
    if (recipe) {
        manualEntries[day][meal] = recipe.name;
        menu[day][meal] = recipeId;
    }
    saveData();
    renderDays();
    
    if (window.currentSelectingDay) {
        exitSelectionMode();
        switchToTab('menu');
    } else {
        renderRecipes();
    }
}

let formTagSelection = new Set();

function renderFormTagChips() {
    const container = document.getElementById('recipe-tags-chips');
    if (!container) return;
    const tags = getManagedTags();
    container.innerHTML = '';
    if (tags.length === 0) {
        container.textContent = 'Aucun tag pour le moment — créez-en avec le bouton (+) sous la barre de recherche.';
        return;
    }
    tags.forEach(tag => {
        const chip = document.createElement('span');
        chip.className = 'search-tag-chip' + (formTagSelection.has(tag) ? ' active' : '');
        chip.textContent = tag;
        chip.addEventListener('click', () => {
            if (formTagSelection.has(tag)) {
                formTagSelection.delete(tag);
            } else {
                formTagSelection.add(tag);
            }
            renderFormTagChips();
        });
        container.appendChild(chip);
        container.appendChild(document.createTextNode(' '));
    });
}

// Afficher la modal d'ajout/modification de recette
function showRecipeModal(recipeId) {
    const modal = document.getElementById('recipe-modal');
    const form = document.getElementById('recipe-form');
    
    if (recipeId !== null) {
        const recipe = recipes.find(r => r.id === recipeId);
        document.getElementById('modal-title').textContent = 'Modifier la recette';
        document.getElementById('recipe-name').value = recipe.name;
        document.getElementById('recipe-url').value = recipe.url || '';
        document.getElementById('recipe-modified').checked = recipe.modified === true;
        document.getElementById('recipe-servings').value = recipe.servings || '';
        document.getElementById('recipe-ingredients').value = (recipe.ingredients || []).join('\n');
        document.getElementById('recipe-steps').value = recipe.steps || '';
        document.getElementById('recipe-text').value = recipe.text || '';
        document.getElementById('recipe-image-url').value = recipe.imageUrl || '';
        formTagSelection = new Set((recipe.tags || []).map(t => t.toLowerCase()));
        
        form.dataset.editingId = recipeId;
    } else {
        document.getElementById('modal-title').textContent = 'Ajouter une recette';
        form.reset();
        formTagSelection = new Set();
        document.getElementById('recipe-modified').checked = false;
        form.dataset.editingId = '';
    }
    
    modal.classList.add('active');
    modal.querySelector('.modal-content').scrollTop = 0;
    ingredientsPreviewState = [];
    renderIngredientsPreview();
    renderFormTagChips();
}

// Echapper le HTML pour l'affichage des textes libres
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// Construire la liste de courses a partir des repas affiches (8 jours a partir d'aujourd'hui)
function buildShoppingList() {
    const daysToShow = getDaysToShow(new Date());
    const entries = [];

    daysToShow.forEach(dayInfo => {
        const dayMeals = [];
        ['dejeuner', 'diner'].forEach(meal => {
            const recipeId = menu[dayInfo.dateKey]?.[meal];
            if (recipeId) {
                const recipe = recipes.find(r => r.id === recipeId);
                if (!recipe) return;
                dayMeals.push({
                    recipeId: recipe.id,
                    name: recipe.name,
                    servings: recipe.servings || null,
                    ingredients: (recipe.ingredients || []).filter(l => l.trim())
                });
                return;
            }
            const manualName = (manualEntries[dayInfo.dateKey]?.[meal] || '').trim();
            if (!manualName) return;
            dayMeals.push({
                recipeId: null,
                name: manualName,
                servings: null,
                ingredients: []
            });
        });
        if (dayMeals.length > 0) {
            const date = new Date(dayInfo.dateKey + 'T12:00:00');
            entries.push({
                dayLabel: date.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'short' }),
                meals: dayMeals
            });
        }
    });

    return entries;
}

// Nombre de personnes choisi pour chaque recette de la liste de courses
// (cle : id de recette, valeur : nombre de personnes ; absent = valeur de la recette).
// Persiste en localStorage : le choix survive aux rechargements et fermetures.
const SHOPPING_SERVINGS_KEY = 'menuShoppingServings';

function loadShoppingServings() {
    try {
        return JSON.parse(localStorage.getItem(SHOPPING_SERVINGS_KEY)) || {};
    } catch {
        return {};
    }
}

function saveShoppingServings() {
    try {
        localStorage.setItem(SHOPPING_SERVINGS_KEY, JSON.stringify(shoppingServings));
    } catch {
        // localStorage plein ou indisponible : le choix restera juste non persiste
    }
}

const shoppingServings = loadShoppingServings();

// Construire les lignes d'ingredients d'une recette en appliquant le nombre de personnes choisi.
function scaledIngredients(recipe, chosenServings) {
    const baseServings = parseInt(recipe.servings, 10);
    if (!recipe.ingredients || recipe.ingredients.length === 0) return { lines: recipe.ingredients || [], canScale: false };
    if (!Number.isFinite(baseServings) || baseServings <= 0) return { lines: recipe.ingredients, canScale: false };
    const hasParseableQty = recipe.ingredients.some(line => {
        const p = parseIngredientLine(line);
        return p && p.type === 'parsed' && p.qty && formatQtyValue(p.qty, 1, Boolean(p.unit)) !== null;
    });
    if (!hasParseableQty) return { lines: recipe.ingredients, canScale: false };
    const factor = chosenServings / baseServings;
    if (factor === 1) return { lines: recipe.ingredients, canScale: true };
    const lines = recipe.ingredients.map(line => {
        const parsed = parseIngredientLine(line);
        if (parsed && parsed.type === 'parsed') {
            const scaled = formatQtyValue(parsed.qty, factor, Boolean(parsed.unit));
            if (scaled !== null) {
                return buildIngredientLine(scaled, parsed.unit, parsed.name);
            }
        }
        return line;
    });
    return { lines, canScale: true };
}

// Rendre la liste de courses avec selecteur de portions par recette.
// Le changement de portions recalcule les quantites en direct (rien n'est sauvegarde).
function renderShoppingList() {
    const contentEl = document.getElementById('shopping-list-content');
    if (!contentEl) return;

    const entries = buildShoppingList();
    if (entries.length === 0) {
        contentEl.innerHTML = '<div class="shopping-list-empty">Aucun repas planifi\u00e9 dans les jours affich\u00e9s.</div>';
        return;
    }

    let html = '';
    entries.forEach((day, index) => {
        if (index > 0) {
            html += '<div class="shopping-day-sep"></div>';
        }
        html += `<div class="shopping-day-label">${escapeHtml(day.dayLabel)}</div>`;
        day.meals.forEach(entry => {
            html += `<div class="shopping-recipe-name">${escapeHtml(entry.name)}</div>`;
            if (entry.ingredients.length === 0) {
                html += '<div class="shopping-no-ingredients">Pas d\u2019ingr\u00e9dients enregistr\u00e9s pour cette recette</div>';
                return;
            }
            if (!entry.recipeId) return;
            const recipe = recipes.find(r => r.id === entry.recipeId);
            if (!recipe) return;
            const chosen = shoppingServings[entry.recipeId] || parseInt(recipe.servings, 10) || null;
            const { lines, canScale } = scaledIngredients(recipe, chosen);
            if (canScale && chosen) {
                html += `
                    <div class="shopping-servings">
                        <span>pour</span>
                        <button type="button" class="servings-btn" data-recipe-id="${entry.recipeId}" data-action="dec" aria-label="Moins de personnes">\u2212</button>
                        <span class="servings-value">${chosen}</span>
                        <button type="button" class="servings-btn" data-recipe-id="${entry.recipeId}" data-action="inc" aria-label="Plus de personnes">+</button>
                        <span>personnes</span>
                    </div>`;
            }
            html += '<ul>' + lines.map(i => `<li>${escapeHtml(i)}</li>`).join('') + '</ul>';
        });
    });
    contentEl.innerHTML = html;

    contentEl.querySelectorAll('.servings-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const recipeId = btn.dataset.recipeId;
            const recipe = recipes.find(r => r.id === recipeId);
            if (!recipe) return;
            const current = shoppingServings[recipeId] || parseInt(recipe.servings, 10) || 1;
            const next = btn.dataset.action === 'inc' ? current + 1 : Math.max(1, current - 1);
            shoppingServings[recipeId] = next;
            saveShoppingServings();
            renderShoppingList();
        });
    });
}

// Ouvrir la modal liste de courses
function openShoppingListModal() {
    const modal = document.getElementById('shopping-list-modal');
    const contentEl = document.getElementById('shopping-list-content');
    if (!modal || !contentEl) return;

    renderShoppingList();
    modal.classList.add('active');
}

// Copier la liste de courses dans le presse-papiers (texte brut, pret pour Keep) — bouton retire en v44.004
function copyShoppingList() {
    const entries = buildShoppingList();
    const lines = [];

    entries.forEach(day => {
        lines.push('== ' + day.dayLabel);
        day.meals.forEach(entry => {
            lines.push('== ' + entry.name);
            if (entry.ingredients.length > 0) {
                let ingredientLines = entry.ingredients;
                if (entry.recipeId) {
                    const recipe = recipes.find(r => r.id === entry.recipeId);
                    if (recipe) {
                        const chosen = shoppingServings[entry.recipeId] || parseInt(recipe.servings, 10) || null;
                        ingredientLines = scaledIngredients(recipe, chosen).lines;
                    }
                }
                ingredientLines.forEach(i => lines.push('- ' + i));
            } else {
                lines.push('(pas d\u2019ingr\u00e9dients enregistr\u00e9s)');
            }
            lines.push('');
        });
    });

    const text = lines.join('\n').trim();
    if (!text) {
        alert('Aucun repas planifi\u00e9 : rien \u00e0 copier.');
        return;
    }

    const copyBtn = document.getElementById('shopping-list-copy-btn');
    navigator.clipboard.writeText(text).then(() => {
        const original = copyBtn.textContent;
        copyBtn.textContent = 'Copi\u00e9 !';
        setTimeout(() => { copyBtn.textContent = original; }, 1500);
    }).catch(() => {
        alert('Copie impossible dans le presse-papiers.');
    });
}

// Extraire une recette depuis une URL via la Cloud Function (IA Mistral)
async function extractRecipeFromUrl() {
    const urlInput = document.getElementById('recipe-url');
    const btn = document.getElementById('extract-recipe-btn');
    if (!urlInput || !btn) return;

    const url = urlInput.value.trim();
    if (!url) {
        alert('Colle d\u2019abord l\u2019URL de la recette dans le champ URL.');
        urlInput.focus();
        return;
    }
    if (!cloudReady || !firebaseApp) {
        alert('Connexion au cloud pas encore pr\u00eate, r\u00e9essaie dans quelques secondes.');
        return;
    }

    const originalLabel = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '⏳ Extraction en cours\u2026';

    try {
        const { getFunctions, httpsCallable } = await import('https://www.gstatic.com/firebasejs/12.19.0/firebase-functions.js');
        const functions = getFunctions(firebaseApp, 'europe-west1');
        const extractRecipe = httpsCallable(functions, 'extractRecipe');
        const result = await extractRecipe({ url });
        const recipe = result?.data?.recipe;
        if (!recipe || !recipe.name) {
            throw new Error('Aucune recette d\u00e9tect\u00e9e sur cette page.');
        }

        // Pre-remplissage : on ecrase uniquement les champs vides pour ne pas detruire une saisie en cours
        const nameInput = document.getElementById('recipe-name');
        if (!nameInput.value.trim() && recipe.name) nameInput.value = recipe.name;
        if (recipe.servings) document.getElementById('recipe-servings').value = recipe.servings;
        if (recipe.ingredients && recipe.ingredients.length > 0) {
            document.getElementById('recipe-ingredients').value = recipe.ingredients.join('\n');
            renderIngredientsPreview();
        }
        if (recipe.steps) document.getElementById('recipe-steps').value = recipe.steps;
        const imageInput = document.getElementById('recipe-image-url');
        if (!imageInput.value.trim() && recipe.imageUrl) imageInput.value = recipe.imageUrl;
    } catch (err) {
        const message = err?.message || 'Extraction impossible.';
        alert('Extraction \u00e9chou\u00e9e : ' + message);
    } finally {
        btn.disabled = false;
        btn.innerHTML = originalLabel;
    }
}

// ===== Decomposition des ingredients : quantite + unite + nom =====

// Unites reconnaissables dans une ligne d'ingredient.
// Les cles sont les libelles normalises affiches dans l'apercu ; chaque tableau
// liste les variantes acceptees (singulier/pluriel, abrege, anglais...).
const INGREDIENT_UNITS = {
    'g': ['g', 'gr', 'gramme', 'grammes', 'gram', 'grams'],
    'kg': ['kg', 'kilo', 'kilos', 'kilogramme', 'kilogrammes'],
    'mg': ['mg', 'milligramme', 'milligrammes'],
    'ml': ['ml', 'millilitre', 'millilitres'],
    'cl': ['cl', 'centilitre', 'centilitres'],
    'dl': ['dl', 'decilitre', 'decilitres'],
    'l': ['l', 'litre', 'litres'],
    'c. à s.': ['c. a s.', 'c. à s.', 'c a s', 'càs', 'cas', 'cs', 'c.s.', 'cuillere a soupe', 'cuillère à soupe', 'cuilleres a soupe', 'cuillères à soupe', 'c. a soupe', 'c. à soupe', 'tbsp', 'tbsps', 'tablespoon', 'tablespoons'],
    'c. à c.': ['c. a c.', 'c. à c.', 'c a c', 'càc', 'cac', 'cc', 'c.c.', 'cuillere a cafe', 'cuillère à café', 'cuilleres a cafe', 'cuillères à café', 'c. a cafe', 'c. à café', 'tsp', 'tsps', 'teaspoon', 'teaspoons'],
    'tasse': ['tasse', 'tasses', 'cup', 'cups'],
    'pincée': ['pincée', 'pincee', 'pincées', 'pincees'],
    'poignée': ['poignée', 'poignee', 'poignées', 'poignees'],
    'tranche': ['tranche', 'tranches'],
    'gousse': ['gousse', 'gousses'],
    'feuille': ['feuille', 'feuilles'],
    'botte': ['botte', 'bottes'],
    'brin': ['brin', 'brins'],
    'sachet': ['sachet', 'sachets'],
    'boîte': ['boîte', 'boite', 'boîtes', 'boites'],
    'barquette': ['barquette', 'barquettes'],
    'pot': ['pot', 'pots'],
    'verre': ['verre', 'verres'],
    'noix': ['noix'],
    'noisette': ['noisette', 'noisettes'],
    'oz': ['oz', 'ounce', 'ounces'],
    'lb': ['lb', 'lbs', 'pound', 'pounds'],
    'pinte': ['pinte', 'pintes', 'pint', 'pints'],
};

// Toutes les variantes, triees de la plus longue a la plus courte pour que
// "cuillere a soupe" soit reconnue avant "c. a s." avant "cs".
const INGREDIENT_UNIT_VARIANTS = Object.entries(INGREDIENT_UNITS)
    .flatMap(([canonical, variants]) => variants.map(v => [v, canonical]))
    .sort((a, b) => b[0].length - a[0].length);

const INGREDIENT_QTY_RE = /^(\d+\s*\/\s*\d+|\d+(?:[.,]\d+)?(?:\s*[-–—]\s*\d+(?:[.,]\d+)?)?|[½¼¾⅓⅔⅛⅕⅖⅗⅘⅙])(?:\s*(.*))?$/;

// Decomposer une ligne d'ingredient en { qty, unit, name } quand c'est possible.
// Retourne { type: 'group', text } pour un sous-titre de groupe,
// { type: 'text', text } pour une ligne sans quantite reconnaissable,
// { type: 'parsed', qty, unit, name } sinon, ou null pour une ligne vide.
function parseIngredientLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return null;
    if (/.*[:：]\s*$/.test(trimmed)) {
        return { type: 'group', text: trimmed.replace(/\s*[:：]\s*$/, ' :') };
    }
    const qtyMatch = trimmed.match(INGREDIENT_QTY_RE);
    if (!qtyMatch) {
        return { type: 'text', text: trimmed };
    }
    const qty = qtyMatch[1].trim();
    const rest = (qtyMatch[2] || '').trim();
    if (!rest) {
        return { type: 'text', text: trimmed };
    }
    const restLower = rest.toLowerCase();
    for (const [variant, canonical] of INGREDIENT_UNIT_VARIANTS) {
        if (restLower.startsWith(variant.toLowerCase() + ' ') || restLower === variant.toLowerCase()) {
            let name = rest.slice(variant.length).trim();
            name = name.replace(/^(d'|de\s+)/i, '');
            return { type: 'parsed', qty, unit: canonical, name: name.trim() };
        }
    }
    // Quantite reconnaissable sans unite connue (ex: "3 oeufs") : quantite + nom
    return { type: 'parsed', qty, unit: '', name: rest };
}

// Reconstruire une ligne d'ingredient a partir de qty/unit/name
function buildIngredientLine(qty, unit, name) {
    const q = (qty || '').trim();
    const u = (unit || '').trim();
    const n = (name || '').trim();
    if (!q && !u) return n;
    const qtyIsOne = /^1(?:[.,]0+)?$/.test(q);
    let unitOut = u;
    if (!qtyIsOne && /^[a-zéèà]+$/i.test(unitOut) && !/s$/i.test(unitOut) && !['g', 'kg', 'mg', 'ml', 'cl', 'dl', 'l', 'oz', 'lb', 'noix'].includes(unitOut.toLowerCase())) {
        unitOut += 's';
    }
    let line = [q, unitOut].filter(Boolean).join(' ');
    if (n) {
        if (u) {
            line += /^[aàâeéèêëiîïoôuùûhyœ]/i.test(n) ? " d'" : ' de ';
        } else {
            line += ' ';
        }
        line += n;
    }
    return line;
}

// Etat de l'apercu : une entree par ligne du textarea (index preserving pour resynchroniser)
let ingredientsPreviewState = [];

// Reconstituer le contenu du textarea depuis l'etat de l'apercu.
// Les evenements artificiels servent au re-rendu final (hors saisie dans un champ).
let ingredientsPreviewSyncing = false;

function syncIngredientsTextarea() {
    const textarea = document.getElementById('recipe-ingredients');
    ingredientsPreviewSyncing = true;
    textarea.value = ingredientsPreviewState.map(entry => entry ? entry.line : '').join('\n');
    ingredientsPreviewState._raw = textarea.value;
    ingredientsPreviewSyncing = false;
}

// Afficher l'apercu decompose (quantite | unite | nom) sous le textarea des ingredients.
// Chaque champ est editable : la modification met a jour la ligne correspondante du textarea.
function renderIngredientsPreview() {
    if (ingredientsPreviewSyncing) return;
    const textarea = document.getElementById('recipe-ingredients');
    const container = document.getElementById('ingredients-parsed');
    if (!textarea || !container) return;

    const lines = textarea.value.split(/\r?\n/);
    // Recharger l'etat uniquement si le contenu a change depuis la derniere saisie dans les champs
    if (textarea.value !== (ingredientsPreviewState._raw || '')) {
        ingredientsPreviewState = lines.map(line => {
            const parsed = parseIngredientLine(line);
            if (!parsed) return null;
            return { ...parsed, line: line.trim() };
        });
        ingredientsPreviewState._raw = textarea.value;
    }

    container.innerHTML = '';
    const hasItems = ingredientsPreviewState.some(Boolean);
    container.classList.toggle('has-items', hasItems);
    if (!hasItems) return;

    ingredientsPreviewState.forEach((entry, index) => {
        if (!entry) return;
        const row = document.createElement('div');
        row.className = 'ingredient-parsed-row';

        const updateEntry = (patch) => {
            Object.assign(entry, patch);
            if (entry.type === 'parsed') {
                entry.line = buildIngredientLine(entry.qty, entry.unit, entry.name);
            } else {
                entry.line = entry.text;
            }
            ingredientsPreviewState._raw = null;
            syncIngredientsTextarea();
        };

        if (entry.type === 'group') {
            row.classList.add('ing-group');
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'ing-name';
            input.value = entry.text;
            input.setAttribute('aria-label', 'Sous-titre de groupe');
            input.addEventListener('input', () => updateEntry({ text: input.value }));
            row.appendChild(input);
        } else if (entry.type === 'parsed') {
            const qtyInput = document.createElement('input');
            qtyInput.type = 'text';
            qtyInput.className = 'ing-qty';
            qtyInput.value = entry.qty;
            qtyInput.setAttribute('aria-label', 'Quantité');
            qtyInput.addEventListener('input', () => updateEntry({ qty: qtyInput.value }));
            const unitInput = document.createElement('input');
            unitInput.type = 'text';
            unitInput.className = 'ing-unit';
            unitInput.value = entry.unit;
            unitInput.setAttribute('aria-label', 'Unité');
            unitInput.addEventListener('input', () => updateEntry({ unit: unitInput.value }));
            const nameInput = document.createElement('input');
            nameInput.type = 'text';
            nameInput.className = 'ing-name';
            nameInput.value = entry.name;
            nameInput.setAttribute('aria-label', 'Nom de l\u2019ingrédient');
            nameInput.addEventListener('input', () => updateEntry({ name: nameInput.value }));
            row.append(qtyInput, unitInput, nameInput);
        } else {
            row.classList.add('ing-unparsed');
            const label = document.createElement('span');
            label.className = 'ing-unparsed-label';
            label.textContent = 'texte';
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'ing-name';
            input.value = entry.text;
            input.setAttribute('aria-label', 'Ingrédient');
            input.addEventListener('input', () => updateEntry({ text: input.value }));
            row.append(label, input);
        }
        container.appendChild(row);
    });
}

// Fermer une modal
function closeModal(modal) {
    modal.classList.remove('active');
    
    if (modal.id === 'view-recipe-modal') {
        releaseWakeLock();
    }
    
    const form = document.getElementById('recipe-form');
    if (form) {
        form.reset();
        form.dataset.editingId = '';
    }
    
    delete window.currentSelectingDay;
    delete window.currentSelectingMeal;
    
    document.querySelectorAll('.recipe-card').forEach(card => {
        card.classList.remove('selected');
    });
}


// Gérer la soumission du formulaire de recette
function handleRecipeForm(e) {
    e.preventDefault();
    
    const form = e.target;
    const recipeId = form.dataset.editingId;
    const name = document.getElementById('recipe-name').value.trim();
    const url = document.getElementById('recipe-url').value.trim();
    const modifiedCheckbox = document.getElementById('recipe-modified');
    const modified = !url || modifiedCheckbox.checked;
    const servings = document.getElementById('recipe-servings').value.trim();
    const ingredients = document.getElementById('recipe-ingredients').value
        .split(/\r?\n/).map(l => l.trim()).filter(l => l);
    const steps = document.getElementById('recipe-steps').value.trim();
    const text = document.getElementById('recipe-text').value.trim();
    const manualImage = document.getElementById('recipe-image-url').value.trim();
    
    if (!name) {
        alert('Le nom de la recette est obligatoire');
        return;
    }
    

    const tags = Array.from(formTagSelection);
    
    const finalId = recipeId || Date.now().toString();
    
    const existingRecipe = recipes.find(r => r.id === finalId);
    
    const recipeData = {
        id: finalId,
        name,
        url: url || null,
        modified,
        ingredients,
        servings: servings || null,
        text: text || null,
        steps: steps || null,
        imageUrl: manualImage || (existingRecipe ? existingRecipe.imageUrl : null),
        category: (recipeId && existingRecipe && existingRecipe.category) || null,
        tags,
        createdAt: recipeId ? recipes.find(r => r.id === recipeId).createdAt : new Date().toISOString(),
        lastModified: new Date().toISOString()
    };
    
    if (recipeId) {
        const index = recipes.findIndex(r => r.id === recipeId);
        recipes[index] = recipeData;
    } else {
        recipes.push(recipeData);
    }
    
    saveData();
    closeModal(document.getElementById('recipe-modal'));
    renderRecipes();
    
    // Récupérer l'image APRÈS enregistrement (évite que le formulaire écrase l'image)
    if (url && !manualImage) {
        fetchRecipeImage(url, finalId);
    }
}

// Récupérer l'image d'une recette de type lien via l'API Microlink
async function fetchRecipeImage(url, recipeId) {
    // Liens YouTube : utiliser la miniature officielle de la vidéo (fiable, sans quota)
    const ytMatch = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([\w-]{6,})/);
    if (ytMatch) {
        const imageUrl = 'https://img.youtube.com/vi/' + ytMatch[1] + '/hqdefault.jpg';
        const index = recipes.findIndex(r => r.id === recipeId || (r.url === url));
        if (index !== -1 && !recipes[index].imageUrl) {
            recipes[index] = { ...recipes[index], imageUrl: imageUrl };
            await saveData();
            renderRecipes();
            return true;
        }
    }
    
    try {
        const response = await fetch('https://api.microlink.io/?url=' + encodeURIComponent(url));
        const json = await response.json();
        if (json.status === 'success' && json.data && json.data.image && json.data.image.url) {
            const imageUrl = json.data.image.url;
            const index = recipes.findIndex(r => r.id === recipeId || (r.url === url));
            if (index !== -1 && !recipes[index].imageUrl) {
                recipes[index] = { ...recipes[index], imageUrl: imageUrl };
                await saveData();
                renderRecipes();
                return true;
            }
        }
    } catch (error) {
        console.warn('Impossible de récupérer l\u2019image de la recette :', error);
    }
    return false;
}

// Rattraper les images manquantes (créées hors ligne par exemple) une fois en ligne
async function retryMissingImages() {
    // Limiter le rattrapage à une fois par jour, max 10 tentatives (quota gratuit Microlink)
    const today = new Date().toISOString().slice(0, 10);
    if (localStorage.getItem('menuLastImageRetry2') === today) {
        return;
    }
    localStorage.setItem('menuLastImageRetry2', today);
    
    const missing = recipes.filter(r => r.url && !r.imageUrl);
    let attempts = 0;
    for (const recipe of missing) {
        if (attempts >= 10) break;
        attempts++;
        // En cas d'échec (site bloquant), continuer avec les autres recettes
        await fetchRecipeImage(recipe.url, recipe.id);
    }
}

// Afficher les ingredients dans la vue de lecture, avec ajusteur de portions :
// changer le nombre de personnes recalcule les quantites parseables a la volee
// (la recette enregistree n'est pas modifiee).
const viewServingsState = { recipeId: null, servings: null };

const UNICODE_FRACTIONS = { '½': 0.5, '¼': 0.25, '¾': 0.75, '⅓': 1/3, '⅔': 2/3, '⅛': 0.125, '⅕': 0.2, '⅖': 0.4, '⅗': 0.6, '⅘': 0.8, '⅙': 1/6 };

function formatQtyValue(qty, factor, hasUnit) {
    const value = qty.replace(',', '.');
    // Plage "2-3" : mettre a l'echelle chaque borne
    const range = value.match(/^(\d+(?:\.\d+)?)\s*[-–—]\s*(\d+(?:\.\d+)?)$/);
    if (range) {
        const low = formatQtyValue(range[1], factor, hasUnit);
        const high = formatQtyValue(range[2], factor, hasUnit);
        if (low === null || high === null) return null;
        return `${low}-${high}`;
    }
    let num = null;
    const frac = value.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
    if (frac) num = parseFloat(frac[1]) / parseFloat(frac[2]);
    else if (UNICODE_FRACTIONS[value] !== undefined) num = UNICODE_FRACTIONS[value];
    else if (/^\d+(\.\d+)?$/.test(value)) num = parseFloat(value);
    else return null;
    const scaled = num * factor;
    // Sans unite (ex: oeufs), arrondir au quart et afficher en fractions (½, ¼, ¾)
    if (!hasUnit && factor !== 1) {
        const quartered = Math.max(0.25, Math.round(scaled * 4) / 4);
        const whole = Math.floor(quartered);
        const frac = Math.round((quartered - whole) * 100) / 100;
        const fracGlyph = { 0.25: '¼', 0.5: '½', 0.75: '¾' }[frac];
        if (fracGlyph) return whole > 0 ? `${whole} ${fracGlyph}` : fracGlyph;
        return String(whole).replace('.', ',');
    }
    const rounded = Math.round(scaled * 100) / 100;
    return String(rounded).replace('.', ',');
}

function renderViewIngredients(recipe) {
    const ingredientsEl = document.getElementById('view-recipe-ingredients');
    if (viewServingsState.recipeId !== recipe.id) {
        viewServingsState.recipeId = recipe.id;
        viewServingsState.servings = parseInt(recipe.servings, 10) || null;
    }
    const baseServings = parseInt(recipe.servings, 10);
    const currentServings = viewServingsState.servings;
    const canScale = Number.isFinite(baseServings) && baseServings > 0
        && recipe.ingredients.some(line => {
            const p = parseIngredientLine(line);
            return p && p.type === 'parsed' && p.qty && formatQtyValue(p.qty, 1, Boolean(p.unit)) !== null;
        });

    let headerHtml = '<strong>Ingrédients</strong>';
    if (canScale) {
        headerHtml = `
            <div class="servings-adjuster">
                <strong>Ingrédients — pour</strong>
                <button type="button" class="servings-btn" data-action="dec" aria-label="Moins de personnes">−</button>
                <span class="servings-value">${currentServings}</span>
                <button type="button" class="servings-btn" data-action="inc" aria-label="Plus de personnes">+</button>
                <strong>personnes</strong>
            </div>`;
    } else if (recipe.servings) {
        headerHtml = `<strong>Ingrédients — pour ${recipe.servings} personnes</strong>`;
    }

    const factor = canScale && currentServings ? currentServings / baseServings : 1;
    const itemsHtml = recipe.ingredients.map(line => {
        if (!line.trim()) return '<li class="ingredients-sep">&nbsp;</li>';
        if (line.trim().endsWith(':')) {
            return `<li class="ingredients-title">${escapeHtml(line)}</li>`;
        }
        const parsed = parseIngredientLine(line);
        if (parsed && parsed.type === 'parsed' && factor !== 1) {
            const scaled = formatQtyValue(parsed.qty, factor, Boolean(parsed.unit));
            if (scaled !== null) {
                const unitOut = parsed.unit
                    ? (parseFloat(scaled.replace(',', '.')) === 1
                        ? singularizeUnit(parsed.unit)
                        : pluralizeUnit(parsed.unit, scaled))
                    : '';
                const unitHtml = parsed.unit
                    ? ` <span class="ing-unit">${escapeHtml(unitOut)}</span> de `
                    : ' ';
                return `<li><span class="ing-qty-scaled">${escapeHtml(scaled)}</span>${unitHtml}${escapeHtml(parsed.name)}</li>`;
            }
        }
        return `<li>${escapeHtml(line)}</li>`;
    }).join('');
    ingredientsEl.innerHTML = `${headerHtml}<ul>${itemsHtml}</ul>`;

    if (canScale) {
        ingredientsEl.querySelectorAll('.servings-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const action = btn.dataset.action;
                const current = viewServingsState.servings || baseServings;
                const next = action === 'inc' ? current + 1 : Math.max(1, current - 1);
                viewServingsState.servings = next;
                renderViewIngredients(recipe);
            });
        });
    }
}

function singularizeUnit(unit) {
    if (/s$/i.test(unit) && !['os','ais'].includes(unit.slice(-2).toLowerCase())) return unit.slice(0, -1);
    return unit;
}

function pluralizeUnit(unit, qty) {
    if (/^(g|kg|mg|ml|cl|dl|l|oz|lb|noix)$/i.test(unit)) return unit;
    if (!/s$/i.test(unit) && /^[a-zéèà]+$/i.test(unit)) return unit + 's';
    return unit;
}

let wakeLockSentinel = null;
let cookingModeActive = false;

function updateCookingModeSwitch() {
    const sw = document.getElementById('cooking-mode-switch');
    const label = document.querySelector('.cooking-mode');
    if (!sw || !label) return;
    sw.checked = cookingModeActive;
    label.classList.toggle('active', cookingModeActive);
}

async function acquireWakeLock() {
    if (!('wakeLock' in navigator)) return false;
    try {
        wakeLockSentinel = await navigator.wakeLock.request('screen');
        wakeLockSentinel.addEventListener('release', onWakeLockRelease);
        return true;
    } catch (err) {
        wakeLockSentinel = null;
        return false;
    }
}

function onWakeLockRelease() {
    wakeLockSentinel = null;
    if (cookingModeActive && document.visibilityState === 'visible') {
        acquireWakeLock();
    }
}

async function releaseWakeLock() {
    cookingModeActive = false;
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    if (sentinel) {
        try {
            await sentinel.release();
        } catch (err) {}
    }
    updateCookingModeSwitch();
}

function flashCookingModeLabel(message) {
    const label = document.querySelector('.cooking-mode-label');
    if (!label) return;
    label.textContent = message;
    setTimeout(() => {
        if (label.textContent === message) label.textContent = 'Mode cuisine';
    }, 3000);
}

async function setCookingMode(on) {
    if (!on) {
        await releaseWakeLock();
        return;
    }
    if (!('wakeLock' in navigator)) {
        flashCookingModeLabel('⚠️ non supporté ici');
        updateCookingModeSwitch();
        return;
    }
    const ok = await acquireWakeLock();
    if (ok) {
        cookingModeActive = true;
    } else {
        flashCookingModeLabel('⚠️ verrouillage refusé');
    }
    updateCookingModeSwitch();
}

// Afficher une recette dans la modal de visualisation
function showRecipeDetails(recipeId) {
    window.currentViewedRecipeId = recipeId;
    releaseWakeLock();
    const recipe = recipes.find(r => r.id === recipeId);
    const modal = document.getElementById('view-recipe-modal');
    
    const titleEl = document.getElementById('view-recipe-title');
    titleEl.textContent = recipe.name;
    const existingBadge = titleEl.querySelector('.modified-badge');
    if (existingBadge) existingBadge.remove();
    if (recipe.url && recipe.modified === true) {
        const badge = document.createElement('span');
        badge.className = 'modified-badge';
        badge.textContent = 'recette modifiée';
        titleEl.appendChild(badge);
    }
    
    const imageEl = document.getElementById('view-recipe-image');
    if (recipe.imageUrl) {
        imageEl.onerror = function() {
            this.onerror = null;
            this.src = 'https://images.weserv.nl/?url=' + encodeURIComponent(recipe.imageUrl);
        };
        imageEl.src = recipe.imageUrl;
        imageEl.style.display = 'block';
    } else {
        imageEl.src = '';
        imageEl.style.display = 'none';
    }
    
    
    const tagsEl = document.getElementById('view-recipe-tags');
    if (recipe.tags && recipe.tags.length > 0) {
        tagsEl.innerHTML = `<strong>Tags:</strong> ${recipe.tags.map(tag => `<span class="tag">${tag}</span>`).join(' ')}`;
        tagsEl.style.display = 'block';
    } else {
        tagsEl.style.display = 'none';
    }
    
    const urlEl = document.getElementById('view-recipe-url');
    const ingredientsEl = document.getElementById('view-recipe-ingredients');
    const textEl = document.getElementById('view-recipe-text');
    
    if (recipe.ingredients && recipe.ingredients.length > 0) {
        renderViewIngredients(recipe);
        ingredientsEl.style.display = 'block';
    } else {
        ingredientsEl.style.display = 'none';
    }

    const stepsEl = document.getElementById('view-recipe-steps');
    if (recipe.steps) {
        stepsEl.innerHTML = `<strong>Recette:</strong><pre>${recipe.steps}</pre>`;
        stepsEl.style.display = 'block';
    } else {
        stepsEl.style.display = 'none';
    }

    if (recipe.url) {
        urlEl.innerHTML = `<strong>Lien:</strong> <a href="${recipe.url}" target="_blank">${recipe.url}</a>`;
        urlEl.style.display = 'block';
    } else {
        urlEl.style.display = 'none';
    }
    
    if (recipe.text) {
        textEl.innerHTML = `<strong>Notes:</strong><pre>${recipe.text}</pre>`;
        textEl.style.display = 'block';
    } else {
        textEl.style.display = 'none';
    }
    
    modal.classList.add('active');
}

// Supprimer une recette
function deleteRecipe(recipeId) {
    if (confirm('Êtes-vous sûr de vouloir supprimer cette recette ?')) {
        for (const day in menu) {
            for (const meal in menu[day]) {
                if (menu[day][meal] === recipeId) {
                    menu[day][meal] = null;
                    manualEntries[day][meal] = '';
                }
            }
        }
        
        recipes = recipes.filter(r => r.id !== recipeId);
        saveData();
        renderRecipes();
        renderDays();
    }
}

// Rendre la liste des recettes
function renderRecipes(forSelection = false, dayParam = null, mealParam = null) {
    const listEl = document.getElementById('recipes-list');
    const searchTerm = document.getElementById('recipe-search')?.value.toLowerCase() || '';
    const filterType = 'all';
    
    let filteredRecipes = recipes.filter(recipe => {
        const matchesSearch = recipe.name.toLowerCase().includes(searchTerm) ||
                           (recipe.tags && recipe.tags.some(tag => tag.toLowerCase().includes(searchTerm))) ||
                           (recipe.text && recipe.text.toLowerCase().includes(searchTerm));
        
        const matchesTagFilter = activeTagFilter.size === 0 ||
            (recipe.tags && [...activeTagFilter].every(active =>
                recipe.tags.map(t => t.toLowerCase()).includes(active)));
        
        const matchesFilter = filterType === 'all'
            || (filterType === 'lien' && !!recipe.url)
            || (filterType === 'texte' && !!recipe.text);
        
        return matchesSearch && matchesTagFilter && matchesFilter;
    });
    
    filteredRecipes.sort((a, b) => a.name.localeCompare(b.name, 'fr'));
    
    listEl.innerHTML = '';
    
    if (filteredRecipes.length === 0) {
        listEl.innerHTML = '<div class="no-recipes">Aucune recette trouvée. Ajoutez-en une !</div>';
        return;
    }
    
    let isSelecting = forSelection && dayParam && mealParam;
    let currentSelectingDay = dayParam;
    let currentSelectingMeal = mealParam;
    
    filteredRecipes.forEach(recipe => {
        const card = document.createElement('div');
        card.className = 'recipe-card draggable';
        card.dataset.recipeId = recipe.id;
        card.draggable = isDragEnabled();
        
        if (isSelecting && currentSelectingDay && currentSelectingMeal) {
            if (menu[currentSelectingDay][currentSelectingMeal] === recipe.id) {
                card.classList.add('selected');
            }
        }
        
        card.innerHTML = `
                        ${recipe.imageUrl ? `<div class="recipe-image"><img src="${recipe.imageUrl}" alt="${recipe.name}" loading="lazy" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='https://images.weserv.nl/?url=' + encodeURIComponent('${recipe.imageUrl.replace(/'/g, "\\'")}')"></div>` : ''}
<div class="recipe-title-row">
                <h3>${recipe.name}</h3>
                <button class="btn-icon delete-recipe" title="Supprimer">🗑️</button>
            </div>
            ${!recipe.imageUrl && recipe.text ? `<div class="recipe-notes-preview">${recipe.text}</div>` : ''}
            ${!recipe.imageUrl && !recipe.text && recipe.steps ? `<div class="recipe-notes-preview">${recipe.steps}</div>` : ''}
            ${!recipe.imageUrl && !recipe.text && !recipe.steps && recipe.url ? `<a href="${recipe.url}" target="_blank" rel="noopener noreferrer" class="recipe-link-preview" title="${recipe.url}">${recipe.url}</a>` : ''}
        `;
        
        card.querySelector('.delete-recipe').addEventListener('click', (e) => {
            e.stopPropagation();
            deleteRecipe(recipe.id);
        });
        
        // Sur telephone, le lien preview d'une carte doit ouvrir la recette en lecture,
        // pas naviguer vers le site externe (comme le reste de la carte)
        const linkPreview = card.querySelector('.recipe-link-preview');
        if (linkPreview && window.innerWidth <= 768) {
            linkPreview.addEventListener('click', (e) => {
                e.preventDefault();
            });
        }
        
        // Événements drag & drop pour les recettes
        if (isDragEnabled()) {
            card.addEventListener('dragstart', (ev) => {
                startRecipeDrag(ev, recipe.id);
            });
            card.addEventListener('dragend', (ev) => {
                endRecipeDrag(ev);
            });
        }
        
        // Événement pour la sélection
        card.addEventListener('click', () => {
            if (isSelecting) {
                document.querySelectorAll('.recipe-card').forEach(c => c.classList.remove('selected'));
                card.classList.add('selected');
                
                selectRecipeForMenu(recipe.id, currentSelectingDay, currentSelectingMeal);
                
                closeModal(document.getElementById('recipe-modal'));
            } else {
                showRecipeDetails(recipe.id);
            }
        });
        
        listEl.appendChild(card);
    });
    
    // Événements pour la zone de drop des recettes
    listEl.addEventListener('dragover', allowDrop);
    listEl.addEventListener('dragleave', dragLeave);
    listEl.addEventListener('drop', dropRecipe);
}

// Rendre les jours avec leurs repas
function renderDays() {
    const daysList = document.querySelector('.days-list');
    if (!daysList) return;
    
    const today = new Date();
    const daysToShow = getDaysToShow(today);
    const isMobile = window.innerWidth <= 768;
    const mealBtnLabel = isMobile ? '+' : '-';
    
    daysList.innerHTML = '';
    
    daysToShow.forEach((dayInfo, index) => {
        const dayCard = document.createElement('div');
        dayCard.className = 'day-card';
        dayCard.dataset.day = dayInfo.dateKey;
        
        const dayLabel = dayInfo.dayName;
        const isToday = index === 0;
        
        if (isToday) {
            dayCard.classList.add('today');
        }
        
        dayCard.innerHTML = `
            <h3>${dayLabel}</h3>
            <div class="day-meals">
                <div class="meal-slot" data-meal="dejeuner">
                    <span class="meal-label">Déjeuner :</span>
                    <div class="meal-box ${isToday ? 'today' : ''} ${manualEntries[dayInfo.dateKey]?.dejeuner ? 'has-value' : ''}" 
                         data-day="${dayInfo.dateKey}" data-meal="dejeuner">
                        <span class="meal-box-text ${manualEntries[dayInfo.dateKey]?.dejeuner ? '' : 'empty'}">
                            ${manualEntries[dayInfo.dateKey]?.dejeuner || 'Vide'}
                        </span>
                        ${menu[dayInfo.dateKey]?.dejeuner ? `<button type="button" class="meal-box-link-btn" data-recipe-id="${menu[dayInfo.dateKey].dejeuner}" title="Voir la recette">&#128279;</button>` : ''}
                        <button type="button" class="meal-box-delete-btn" data-day="${dayInfo.dateKey}" data-meal="dejeuner">${mealBtnLabel}</button>
                    </div>
                </div>
                <div class="meal-slot" data-meal="diner">
                    <span class="meal-label">Dîner :</span>
                    <div class="meal-box ${isToday ? 'today' : ''} ${manualEntries[dayInfo.dateKey]?.diner ? 'has-value' : ''}" 
                         data-day="${dayInfo.dateKey}" data-meal="diner">
                        <span class="meal-box-text ${manualEntries[dayInfo.dateKey]?.diner ? '' : 'empty'}">
                            ${manualEntries[dayInfo.dateKey]?.diner || 'Vide'}
                        </span>
                        ${menu[dayInfo.dateKey]?.diner ? `<button type="button" class="meal-box-link-btn" data-recipe-id="${menu[dayInfo.dateKey].diner}" title="Voir la recette">&#128279;</button>` : ''}
                        <button type="button" class="meal-box-delete-btn" data-day="${dayInfo.dateKey}" data-meal="diner">${mealBtnLabel}</button>
                    </div>
                </div>
            </div>
        `;
        
        daysList.appendChild(dayCard);
    });
    
    attachDayEvents();
}

// Attacher les événements aux éléments des jours
function attachDayEvents() {
    // Boutons -/+ : vider la case (bureau) ou ajouter une recette (mobile)
    document.querySelectorAll('.meal-box-delete-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const day = btn.dataset.day;
            const meal = btn.dataset.meal;
            if (btn.textContent.trim() === '+') {
                if (!manualEntries[day]) {
                    manualEntries[day] = { dejeuner: '', diner: '', autre: '' };
                }
                if (!menu[day]) {
                    menu[day] = { dejeuner: null, diner: null };
                }
                showRecipeSelectionForMeal(day, meal);
            } else {
                manualEntries[day][meal] = '';
                menu[day][meal] = null;
                saveData();
                renderDays();
            }
        });
    });
    
    // Boutons lien pour ouvrir la recette
    document.querySelectorAll('.meal-box-link-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            showRecipeDetails(btn.dataset.recipeId);
        });
    });
    
    // Cases de repas (clic pour éditer)
    document.querySelectorAll('.meal-box').forEach(box => {
        box.addEventListener('click', (e) => {
            if (e.target.classList.contains('meal-box-delete-btn')) return;
            if (e.target.classList.contains('meal-box-link-btn')) return;
            if (box.querySelector('.meal-edit-input')) return;
            
            const day = box.dataset.day;
            const meal = box.dataset.meal;
            
            if (!manualEntries[day]) {
                manualEntries[day] = { dejeuner: '', diner: '', autre: '' };
            }
            if (!menu[day]) {
                menu[day] = { dejeuner: null, diner: null };
            }
            const currentText = manualEntries[day][meal] || '';
            const input = document.createElement('input');
            input.type = 'text';
            input.value = currentText;
            input.className = 'meal-edit-input';
            input.id = `edit-${day}-${meal}`;
            input.style.width = '100%';
            input.style.padding = '8px';
            input.style.border = '2px solid var(--primary-color)';
            input.style.borderRadius = '4px';
            
            const textSpan = box.querySelector('.meal-box-text');
            textSpan.textContent = '';
            textSpan.appendChild(input);
            box.draggable = false;
            input.focus();
            
            const saveEdit = () => {
                box.draggable = isDragEnabled();
                manualEntries[day][meal] = input.value;
                box.classList.toggle('has-value', !!input.value);
                // Texte vide ou nom de la recette liee absent : supprimer le lien
                const linkedId = menu[day] ? menu[day][meal] : null;
                if (linkedId) {
                    const linkedRecipe = recipes.find(r => r.id === linkedId);
                    const linkedName = linkedRecipe ? linkedRecipe.name : null;
                    const textOk = linkedName && input.value.trim() &&
                        input.value.toLowerCase().includes(linkedName.toLowerCase());
                    if (!textOk) {
                        menu[day][meal] = null;
                    }
                }
                saveData();
                renderDays();
            };
            
            input.addEventListener('blur', saveEdit);
            input.addEventListener('keypress', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    saveEdit();
                }
            });
        });
        
        // Drag & Drop pour les repas
        box.draggable = isDragEnabled();
        if (isDragEnabled()) {
            box.addEventListener('dragstart', (ev) => {
                if (box.querySelector('.meal-edit-input') || !window.getSelection().isCollapsed) {
                    ev.preventDefault();
                    return;
                }
                startMealDrag(ev, box.dataset.day, box.dataset.meal);
            });
            box.addEventListener('dragend', (ev) => endMealDrag(ev));
        }
        box.addEventListener('dragover', allowDrop);
        box.addEventListener('dragleave', dragLeave);
        box.addEventListener('drop', dropMeal);
        
        // Drag & Drop pour les recettes
        box.addEventListener('drop', dropRecipe);
    });
}

// Initialisation au chargement de la page
document.addEventListener('DOMContentLoaded', init);
