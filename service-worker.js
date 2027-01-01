chrome.action.onClicked.addListener(async (tab) => {
  if (tab.id === undefined || !tab.url) {
    return;
  }

  const url = new URL(tab.url);
  if (url.protocol !== "https:" || !["colonist.io", "www.colonist.io"].includes(url.hostname)) {
    return;
  }

  try {
    await chrome.tabs.sendMessage(tab.id, { type: "TOGGLE_PANEL" });
  } catch (error) {
    console.error("Could not toggle the resource tracker panel.", error);
  }
});
