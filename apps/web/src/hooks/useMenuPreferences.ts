'use client';

import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react';

import { trpc } from '../lib/trpc';

type MenuStates = Record<string, boolean>;

/** The collapsible groups of `AppSidebar`. */
const MENU_KEYS = ['vendite', 'prodotto'];
const SAVE_DELAY_MS = 2000;

const storageKey = (menuKey: string) => `luke-menu-${menuKey}`;

/** What this browser stored, a group with nothing stored being open. A string: equal reads are one snapshot. */
const readBrowserStates = () =>
  JSON.stringify(Object.fromEntries(MENU_KEYS.map(key => [key, window.localStorage.getItem(storageKey(key)) !== 'false'])));

/** Only this hook writes them, so there is nothing to listen to. */
const subscribeToNothing = () => () => {};

/**
 * The open and closed groups of the sidebar. What this browser stored shows at once, the server's
 * states (`users.preferences.menu.get`) replace it when they arrive, and the user's clicks win over
 * both. The result is kept in `localStorage`; clicks are saved to the server 2 s after the last one,
 * or on leaving the app or the page.
 *
 * @returns `{ menuStates, toggleMenu }` — `toggleMenu(key, isOpen)` opens or closes a group;
 *   opening one closes all the others.
 */
export function useMenuPreferences() {
  const { data: serverStates } = trpc.users.preferences.menu.get.useQuery();
  const browserStates = useSyncExternalStore(subscribeToNothing, readBrowserStates, () => '{}');
  const [clickedStates, setClickedStates] = useState<MenuStates>({});
  const menuStates: MenuStates = { ...JSON.parse(browserStates), ...serverStates, ...clickedStates };

  // Only a click is worth saving: before the server answers, the browser's states would replace its own.
  const hasUnsavedClick = useRef(false);
  const { mutate: saveToServer } = trpc.users.preferences.menu.set.useMutation({
    onError: () => { hasUnsavedClick.current = true; }, // sent again with the next click, or on leaving
  });

  const toggleMenu = (menuKey: string, isOpen: boolean) => {
    const others = isOpen ? Object.fromEntries(Object.keys(menuStates).map(key => [key, false])) : {};
    hasUnsavedClick.current = true;
    setClickedStates(prev => ({ ...prev, ...others, [menuKey]: isOpen }));
  };

  const storeInBrowser = useEffectEvent(() => {
    Object.entries(menuStates).forEach(([key, isOpen]) => window.localStorage.setItem(storageKey(key), String(isOpen)));
  });
  const saveClicks = useEffectEvent(() => {
    if (!hasUnsavedClick.current) return;
    hasUnsavedClick.current = false;
    saveToServer(menuStates);
  });

  useEffect(() => {
    storeInBrowser();
  }, [serverStates, clickedStates]);

  useEffect(() => {
    const timer = setTimeout(() => saveClicks(), SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [clickedStates]);

  useEffect(() => {
    const onLeave = () => saveClicks();
    window.addEventListener('beforeunload', onLeave);
    return () => {
      window.removeEventListener('beforeunload', onLeave);
      onLeave();
    };
  }, []);

  return { menuStates, toggleMenu };
}
