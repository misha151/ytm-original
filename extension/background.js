// Клик по иконке расширения: на вкладке YouTube Music — открыть/закрыть меню, иначе — открыть YouTube Music.
chrome.action.onClicked.addListener(async (tab) => {
    if (!tab.url || !tab.url.startsWith('https://music.youtube.com/')) {
        chrome.tabs.create({ url: 'https://music.youtube.com/' });
        return;
    }
    await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        func: () => {
            if (window.__ytmOriginal) window.__ytmOriginal.toggle();
            else alert('YTM Original ещё не загрузился — обнови страницу YouTube Music.');
        },
    });
});
