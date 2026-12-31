import React from 'react';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as jsxRuntime from 'react/jsx-runtime';
import { mountIsland, renderReactHost, unmountLater, unmountReactHost } from './shared/hosts.js';
import { DomIcon, KIcon, KimiIcon, VIcon, VendorIcon } from './shared/icons.jsx';
import {
  bindLegacyObjectToStore,
  createDomainStore,
  sessionStore,
  sessionsListStore,
  uiPrefsStore,
  useSessionStore,
  useSessionsListStore,
  useUiPrefsStore,
} from './shared/stores.js';

if (!window.__AGY_REACT__) {
  window.__AGY_REACT__ = {
    React,
    ReactDOM,
    ReactDOMClient,
    jsxRuntime,
    mountIsland,
    renderReactHost,
    unmountReactHost,
    unmountLater,
    icons: { DomIcon, KimiIcon, KIcon, VendorIcon, VIcon },
    stores: {
      createDomainStore,
      bindLegacyObjectToStore,
      sessionStore,
      sessionsListStore,
      uiPrefsStore,
      useSessionStore,
      useSessionsListStore,
      useUiPrefsStore,
    },
  };
}
