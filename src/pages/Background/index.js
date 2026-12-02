import debounce from 'lodash.debounce';
import { localStorage, syncStorage } from './storageManager';

const tabColors = ['grey', 'yellow', 'blue', 'purple', 'green', 'red', 'pink', 'cyan', 'orange'];

let collapsed = false;


const TAB_GROUP_ID_NONE = -1;

const clearAllWindowKeys = async () => {
    await syncStorage.removePattern('window:');
    await localStorage.removePattern('window:');
};

function matchRuleShort(rule) {
    var escapeRegex = (str) => str.replace(/([.*+?^=!:${}()|\[\]\/\\])/g, "\\$1");
    return new RegExp(rule.split("*").map(escapeRegex).join(".*"));
};

const getGroupRules = async () => {
    const groupRules = await syncStorage.get('groupRules');
    return groupRules ? groupRules.sort((a, b) => a.key - b.key) : [];
};

const getCurrentWindow = async () => {
    const window = await chrome.windows.getCurrent();
    return window;
};

const getRuleForTabGroup = async (tabGroupId) => {
    const windowGroupEntries = await localStorage.getAll(`window:.*:rule:.*:groupId`);
    const match = windowGroupEntries.find(([k, v]) => v === tabGroupId);
    if (match) {
        const [k, v] = match;
        const ruleId = k.replace(new RegExp('window:.*:rule:'), '').replace(':groupId', '')
        const groupRules = await getGroupRules()
        return groupRules.find(r => r.id.toString() === ruleId);
    }
    return null;
};

const getAcidTabGroups = async (windowId = null) => {
    const pattern = windowId ? `window:${windowId}:rule:.*:groupId` : `window:.*:rule:.*:groupId`
    const windowGroupEntries = await localStorage.getAll(pattern);
    return windowGroupEntries.map(([k, v]) => v) || [];
};

// Run a tab-moving operation (group/ungroup) only if the tab is still ours to move.
// Every chrome.tabs.group / chrome.tabs.ungroup call must go through this.
//
// Callers decide what to do from a tab snapshot taken several awaits earlier. In the
// meantime another extension (e.g. Claude in Chrome) may have put the tab into its own
// group, so re-read the tab right before moving it and back off if it now belongs to a
// group that Acid Tabs does not own. Nothing is awaited between the check and the move.
//
// Returns the operation's result, or undefined if the move was skipped.
const moveTabIfStillOurs = async (tabId, initialGroupId, targetGroupId, operation) => {
    const acidTabGroups = await getAcidTabGroups();
    const tab = await chrome.tabs.get(tabId);
    const currentGroupId = tab.groupId;

    console.debug('[acid-tabs] move check', { tabId, initialGroupId, currentGroupId, targetGroupId });
    if (currentGroupId !== initialGroupId) {
        console.warn('[acid-tabs] groupId changed while handling tab', { tabId, initialGroupId, currentGroupId });
    }

    // initialGroupId has already been vetted by the caller (ungrouped, an Acid Tabs
    // group, or a group just re-claimed by adoptGroupIfOwned), so an unchanged groupId is fine.
    const isOurs = currentGroupId === TAB_GROUP_ID_NONE
        || currentGroupId === initialGroupId
        || (targetGroupId !== undefined && currentGroupId === targetGroupId)
        || acidTabGroups.includes(currentGroupId);
    if (!isOurs) {
        console.warn('[acid-tabs] skip: tab is now in a group Acid Tabs does not own', { tabId, currentGroupId });
        return undefined;
    }
    return operation(tab);
};

const ungroupTabIfStillOurs = (tabId, initialGroupId) =>
    moveTabIfStillOurs(tabId, initialGroupId, undefined, (tab) =>
        tab.groupId === TAB_GROUP_ID_NONE ? undefined : chrome.tabs.ungroup(tab.id));

const getTabGroup = async (id) => {
    try {
        return await chrome.tabGroups.get(id);
    } catch (e) {
        return null;
    }
};

const updateTabGroups = async (args = {}) => {
    if (chrome.tabGroups) {
        if (args.collapsed !== undefined) {
            collapsed = args.collapsed;
        }
        const tabGroups = await getAcidTabGroups();
        for (const tabGroupId of tabGroups) {
            try {
                const group = await getTabGroup(tabGroupId)
                if (!group) {
                    console.log('no group');
                    continue
                }
                chrome.tabGroups.update(tabGroupId, args);
                const rule = await getRuleForTabGroup(tabGroupId);
                if (rule) updateTabGroupForRule(group.windowId, group.id, rule);
            } catch (e) {
                console.error(e.stack)
            }
        }
    }
};

const kickoutNonMatchingTabs = async () => {
    const window = await getCurrentWindow();
    const tabGroups = await getAcidTabGroups();
    const rules = await getGroupRules();
    const allTabs = await chrome.tabs.query({ windowId: window.id });
    for (const tabGroupId of tabGroups) {
        const tabsInGroup = allTabs.filter(t => t.groupId === tabGroupId)
        for (const tab of tabsInGroup) {
            const rule = checkForRuleMatch(tab.url, rules) || null;
            if (!rule) await ungroupTabIfStillOurs(tab.id, tab.groupId)
        }
    }
};


const getColorForRule = (rule, rules) => {
    if (rule.color) return rule.color;
    const index = rules.findIndex(r => r.id === rule.id);
    const color = tabColors[index % tabColors.length];
    return color;
}

const getGroupIdForRule = async (windowId, rule) => {
    const key = `window:${windowId}:rule:${rule.id}:groupId`;
    const ruleId = await localStorage.get(key);
    return ruleId;
}

const setGroupIdForRule = async (rule, windowId, groupId) => {
    const key = `window:${windowId}:rule:${rule.id}:groupId`;
    await localStorage.set(key, groupId);
}

const getActiveGroupIds = async (windowId) => {
    const rules = await getGroupRules();
    const groupIds = await Promise.all(rules.map(r => getGroupIdForRule(windowId, r)));
    return groupIds.filter(gId => !!gId) || [];
}

const assignAllTabsInWindow = async () => {
    const tabs = await chrome.tabs.query({ status: 'complete' });
    const window = await getCurrentWindow()
    for (const tab of tabs) {
        await handleTab(tab.id)
    }
    alignTabs(window.id)
}

const checkForRuleMatch = (url, rules) => {
    for (const rule of rules) {
        const lineSplit = rule.pattern.split('\n');
        const patterns = lineSplit
            .reduce((prev, cur) => prev.concat(cur.split(' ')), [])
            .filter(p => p.length)
            .map(p => matchRuleShort(p.trim()));
        for (const pattern of patterns) {
            if (url.match(pattern)) return rule;
        }
    }
    return null;
}

const clearOldWindowEntries = async () => {
    const allWindowEntries = await localStorage.getAll('window:.*:tabGroups');
    const windows = await chrome.windows.getAll();
    const oldWindowEntries = allWindowEntries.filter(([k, v]) => !windows.some(w => k.includes(`window:${w.id}:tabGroups`)))

    const oldKeys = oldWindowEntries.map(([k, _]) => k);
    await localStorage.remove(oldKeys);
}

const clearOldEntries = async () => {
    const allRuleGroupEntries = await localStorage.getAll('window:.*:rule:.*:groupId');
    const rules = await getGroupRules();
    const oldRuleGroupEntries = allRuleGroupEntries.filter(([k, v]) => !rules.some(r => k.includes(`rule:${r.id}:groupId`)))

    for (const [k, groupId] of oldRuleGroupEntries) {
        const tabs = await new Promise(resolve => chrome.tabs.query({}, resolve));
        const tabsStillInGroup = tabs.filter(t => t.groupId === groupId)
        for (const tab of tabsStillInGroup) {
            try {
                await ungroupTabIfStillOurs(tab.id, tab.groupId);
            } catch (e) {
                console.error(e.stack);
            }
        }
    }
    const oldKeys = oldRuleGroupEntries.map(([k, _]) => k);
    await localStorage.remove(oldKeys);
}

const updateTabGroupForRule = async (windowId, groupId, rule) => {
    if (chrome.tabGroups) {
        const rules = await getGroupRules();
        const color = getColorForRule(rule, rules);
        const group = await getTabGroup(groupId);
        if (!group) return;

        const tabs = await new Promise(resolve => chrome.tabs.query({ windowId }, resolve));
        const tabsInGroup = tabs.filter(t => t.groupId === groupId);
        const title = group.collapsed && tabsInGroup.length ? `${rule.name} (${tabsInGroup.length})` : rule.name;
        chrome.tabGroups.update(groupId, { title, color });
    }
}

// Returns the group the tab was put into, or undefined if the tab was left alone
// because it has meanwhile been grouped by someone else.
const getOrCreateTabGroup = async (windowId, tabId, existingGroupId, initialGroupId) => {
    const createNewGroup = () =>
        moveTabIfStillOurs(tabId, initialGroupId, undefined, () =>
            chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } }));

    if (!existingGroupId) return createNewGroup();
    try {
        return await moveTabIfStillOurs(tabId, initialGroupId, existingGroupId, () =>
            chrome.tabs.group({ tabIds: tabId, groupId: existingGroupId }));
    } catch (e) {
        const isNoGroupError = e.message.startsWith('No group with id');
        if (isNoGroupError) return createNewGroup();
        throw e
    }
}

const alignTabs = async (windowId) => {
    if (chrome.tabGroups) {
        const rules = await getGroupRules();
        const orderedRules = rules.sort((a, b) => a.key - b.key);
        const currentTabGroups = await new Promise(resolve => chrome.tabGroups.query({ windowId }, resolve))
        const tabs = await new Promise(resolve => chrome.tabs.query({ windowId }, resolve))
        let offset = tabs.filter(t => t.pinned).length;
        for (const r of orderedRules) {
            const groupId = await getGroupIdForRule(windowId, r);
            const tabsInGroup = tabs.filter(t => t.groupId === groupId);
            if (currentTabGroups.some(g => g.id === groupId)) {
                chrome.tabGroups.move(groupId, { index: offset }, () => {
                    if (chrome.runtime.lastError) {
                        console.log(chrome.runtime.lastError.message);
                    }
                })

                offset = offset + tabsInGroup.length;
            }
        }
    }
}

// Find the rule an unmapped group was created for, judging by its title
// (ignoring the " (n)" suffix added while collapsed) and color.
const findRuleForGroup = (group, rules) => {
    if (!group) return null;
    const title = (group.title || '').replace(/ \(\d+\)$/, '');
    return rules.find(r => r.name === title && getColorForRule(r, rules) === group.color) || null;
};

// Group ids change when Chrome restores groups after a restart, and groups made by
// another install of Acid Tabs are not in our storage. Re-claim such groups when they
// look like ours, so they are not mistaken for groups owned by someone else.
// Returns true if the group should be treated as an Acid Tabs group.
const adoptGroupIfOwned = async (windowId, groupId, rules) => {
    const group = await getTabGroup(groupId);
    const rule = findRuleForGroup(group, rules);
    if (!rule) return false;

    const mappedGroupId = await getGroupIdForRule(windowId, rule);
    const mappedGroup = mappedGroupId !== undefined ? await getTabGroup(mappedGroupId) : null;
    if (!mappedGroup || mappedGroup.windowId !== windowId) {
        await setGroupIdForRule(rule, windowId, groupId);
    }
    // If another live group already holds this rule, the tab is merged into it below.
    return true;
};

const handleTab = async (tabId, retryCount = 3) => {
    try {
        const tab = await chrome.tabs.get(tabId);
        const windowId = tab.windowId;

        const rules = await getGroupRules();

        // Leave tabs alone if they belong to a group that Acid Tabs did not create
        // (e.g. grouped manually by the user or by another extension).
        if (tab.groupId !== undefined && tab.groupId !== TAB_GROUP_ID_NONE) {
            const acidTabGroups = await getAcidTabGroups(windowId);
            if (!acidTabGroups.includes(tab.groupId)) {
                const adopted = await adoptGroupIfOwned(windowId, tab.groupId, rules);
                if (!adopted) return;
            }
        }

        const rule = checkForRuleMatch(tab.url, rules) || null;
        if (rule && !tab.pinned) {
            const existingGroupId = await getGroupIdForRule(windowId, rule);
            const groupId = await getOrCreateTabGroup(windowId, tabId, existingGroupId, tab.groupId);
            if (groupId === undefined) return;

            updateTabGroupForRule(windowId, groupId, rule)
            if (existingGroupId !== groupId) {
                await setGroupIdForRule(rule, windowId, groupId)
            }
        } else {
            const tabGroups = await getAcidTabGroups();
            const inAcidTabGroup = tabGroups.includes(tab.groupId);
            if (inAcidTabGroup) await ungroupTabIfStillOurs(tab.id, tab.groupId);
        }
    } catch (e) {
        // Extra retry logic for dealing with cases where a tab is still being dragged by user
        const isTabMoveError = e.message == 'Tabs cannot be edited right now (user may be dragging a tab).';
        if (isTabMoveError && retryCount > 0) {
            const delay = 250 * retryCount;
            await new Promise(res => setTimeout(res, delay))
            return handleTab(tabId, retryCount - 1)
        }

        console.error(e.stack)
    }
}


// Coalesce bursts of events for the same tab (a navigation fires both onCommitted and
// onUpdated, focus changes fire onActivated) into a single handleTab call. The delay
// also gives other extensions time to finish grouping a tab before we look at it.
const pendingTabTimers = new Map();
const scheduleHandleTab = (tabId, delay, retryCount) => {
    clearTimeout(pendingTabTimers.get(tabId));
    pendingTabTimers.set(tabId, setTimeout(() => {
        pendingTabTimers.delete(tabId);
        handleTab(tabId, retryCount);
    }, delay));
};

chrome.webNavigation.onCommitted.addListener(async ({ tabId, url }) => {
    scheduleHandleTab(tabId, 100, 3)
})

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
    if (changeInfo.url || changeInfo.groupId == -1) {
        scheduleHandleTab(tabId, 100, 3)
    }
})

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
    // Use larger retry count due to higher probability of user still dragging tab
    scheduleHandleTab(tabId, 500, 5)
})

chrome.tabs.onRemoved.addListener((tabId) => {
    clearTimeout(pendingTabTimers.get(tabId));
    pendingTabTimers.delete(tabId);
})

chrome.runtime.onStartup.addListener(async () => {
    await clearAllWindowKeys();
    // Restored groups get new ids; re-claim them now that the old mappings are gone.
    assignAllTabsInWindow();
});

// Scan all existing tabs and assign them
try {
    assignAllTabsInWindow();
    kickoutNonMatchingTabs();
} catch (e) {
    console.error(e.stack);
}

chrome.action.onClicked.addListener(tab => {
    assignAllTabsInWindow();
    kickoutNonMatchingTabs();
});

chrome.commands.onCommand.addListener(command => {
    if (command === 'toggle-collapse') {
        updateTabGroups({ collapsed: !collapsed });
    }
});

chrome.runtime.onMessage.addListener(async (request, sender, sendResponse) => {
    try {
        if (request.updated) {
            await kickoutNonMatchingTabs();
            await clearOldEntries();
            await clearOldWindowEntries();
            assignAllTabsInWindow();
        } else if (request.collapse) {
            updateTabGroups({ collapsed: true })
        } else if (request.expand) {
            updateTabGroups({ collapsed: false })
        }
    } catch (e) {
        console.error(e.stack);
    }
});

const handleTabGroupUpdate = async (tabGroup) => {
    alignTabs(tabGroup.windowId)
    const rules = await getGroupRules();
    for (const r of rules) {
        const gId = await getGroupIdForRule(tabGroup.windowId, r);
        if (gId === tabGroup.id) {
            updateTabGroupForRule(tabGroup.windowId, tabGroup.id, r)
            return
        }
    }
};

// Forget the rule -> group mapping once a group is gone, so that a stale entry
// can never point at a group created later by the user or another extension.
const handleTabGroupRemoved = async (tabGroup) => {
    const entries = await localStorage.getAll(`window:${tabGroup.windowId}:rule:.*:groupId`);
    const staleKeys = entries.filter(([k, v]) => v === tabGroup.id).map(([k, _]) => k);
    if (staleKeys.length) await localStorage.remove(staleKeys);
};

if (chrome.tabGroups) {
    chrome.tabGroups.onUpdated.addListener(debounce(handleTabGroupUpdate, 100, { leading: true, trailing: false }));
    chrome.tabGroups.onRemoved.addListener(handleTabGroupRemoved);
}
