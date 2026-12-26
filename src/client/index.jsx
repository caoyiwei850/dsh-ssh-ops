/**
 * dsh-ssh-ops browser plugin entry.
 *
 * - Official Sidebar mode (requires `sidebarRightTabs` + `sidebarRight`): the
 *   SSH terminal is a TAB of the official right-Sidebar, beside the built-in
 *   Files tab. Registration follows the same public two-stage path every tab
 *   type uses — the type into `ctx.sidebarRightTabs`, the body into the keyed
 *   `sidebar.right.pane.tab` seat under the type's `id`. The session-header
 *   SSH button opens or focuses a tab. The Sidebar guide opens a new tab.
 *   Width, split, fullscreen and collapse are the Sidebar's; no
 *   floating panel, no chat-column margin, no own resize. The legacy floating
 *   drawer for pre-Sidebar DSH has been removed: a host without the Sidebar
 *   services shows no terminal UI (agent tools keep working), so the
 *   registration simply waits and never falls back.
 *
 * Connection lifetime is independent of the view: switching tabs, collapsing
 * the Sidebar, closing the SSH tab, or switching chats never disconnects;
 * terminals are pooled client-side (`terminal-pool.js`) and the host replays
 * output buffered while no view was attached.
 */
import * as React from "react";
import { createServerMentionSource } from "./server-mention.js";
import { createSshApi } from "./api.js";
import { IconTerminal16 } from "./IconTerminal16.jsx";
import { SshSidebarBody } from "./SshSidebarBody.jsx";
import { SshResources } from "./SshResources.jsx";
import { sshUiAnnounceAgentConnections, sshUiSetSurfaceOpener } from "./store.js";
import { startAgentConnectionPoll } from "./agent-connection-poll.js";
import { activateSidebarWhenAvailable } from "./sidebar-lifecycle.js";
import { readHostLanguage, setLanguage } from "./locale.js";
import { installSettingsNavIcon } from "./nav-icon.js";
import { registerSettingsNavIcon } from "./settings-nav-icon.js";
import TYPERT_REMOTE from "../remote.js";

const NS = "ssh-ops";

/** The tab kind this plugin owns in the official Sidebar, and its registry id. */
export const SSH_TAB_KIND = "ssh";
export const SSH_TAB_ID = "dsh-ssh-ops";

export const inject = ["remote", "remote.credentials", "slots", "locale", "connection"];

export async function apply(ctx) {
  const disposers = [];
  /** Track one disposer; on any later failure everything unwinds in reverse. */
  const own = (dispose) => {
    if (typeof dispose === "function") disposers.push(dispose);
    return dispose;
  };
  /**
   * Unwind every tracked disposer in reverse. One throwing disposer must not
   * strand the ones after it, and in the failure path it must not mask the
   * error that triggered the unwind (issue #37).
   */
  const unwind = async () => {
    let failure = null;
    for (const dispose of disposers.reverse()) {
      try {
        await dispose();
      } catch (error) {
        failure ??= error;
      }
    }
    disposers.length = 0;
    if (failure) throw failure;
  };
  /**
   * The whole registration sequence is guarded as one unit (issue #37): the
   * host retries a FAILED plugin by running apply() again WITHOUT a teardown
   * in between, so anything left registered by a mid-apply throw turns every
   * later retry into a misleading duplicate-registration error that buries
   * the original cause. On any failure, roll back everything registered so
   * far and rethrow the real error; a retry then re-reports that same real
   * error — or succeeds outright when the cause was transient.
   */
  try {
    const dispose = await ctx.remote.$mount(TYPERT_REMOTE);
    own(dispose);

    const api = createSshApi(ctx);

    own(ctx.locale.register(NS, {
      zh: {
        serverMentionSection: "SSH 服务器", // i18n-ignore: host locale entry
        missingServerMention: "引用的 SSH 资源已删除，请重新选择。", // i18n-ignore: host locale entry
        settingsSectionLabel: "SSH 资源", // i18n-ignore: host locale entry
        sidebarTabTitle: "SSH 终端", // i18n-ignore: host locale entry
        openSidebarTab: "打开或聚焦 SSH 终端标签", // i18n-ignore: host locale entry
        guideTitle: "新建 SSH 终端", // i18n-ignore: host locale entry
        guideDescription: "连接服务器，使用终端、远程文件、转发、快捷命令与数据库工具" // i18n-ignore: host locale entry
      },
      en: {
        serverMentionSection: "SSH servers",
        missingServerMention: "The referenced SSH resource was deleted. Select another server.",
        settingsSectionLabel: "SSH Resources",
        sidebarTabTitle: "SSH Terminal",
        openSidebarTab: "Open or focus the SSH terminal tab",
        guideTitle: "New SSH Terminal",
        guideDescription: "Connect to servers with a terminal, remote files, tunnels, snippets, and database tools"
      }
    }));

    const hostT = ctx.locale.bind(NS);

    own(ctx.inject(["inputTriggers"], (scope) => {
      scope.effect(() => scope.inputTriggers.registerSource(createServerMentionSource(api, hostT)),
        "dsh-ssh-ops: server mentions");
    }));

    // Follow DSH Settings → Language unless an operator pinned the plugin
    // language. Persist actual changes for agent-visible messages.
    own(syncLanguageWithHost(api, ctx));

    // The Sidebar's service faces may be provided after this bundle is
    // evaluated; register through the delayed lifecycle instead of a one-time
    // ctx.get() snapshot that would permanently miss them. There is no fallback
    // surface anymore — if the Sidebar path fails, the error is only reported.
    own(activateSidebarWhenAvailable(ctx, {
      registerSidebar: (sidebarCtx) => applySidebarRegistrations(sidebarCtx, { api, hostT }),
      onSidebarError: (error) => {
        console.error("[dsh-ssh-ops] sidebar tab registration failed; no terminal surface available:", error);
      }
    }));

    // The native icon slot is optional on older hosts. Its lifetime owns the
    // legacy DOM fallback so exactly one icon is active at a time.
    own(registerSettingsNavIcon({
      slots: ctx.slots,
      component: SettingsTerminalIcon,
      fallback: () => installSettingsNavIcon(ctx, () => hostT("settingsSectionLabel")),
      onError: (error) => console.error("[dsh-ssh-ops] settings nav icon unavailable:", error)
    }));

    // Optional host services must be obtained inside their own injection
    // scopes. Accessing an undeclared remote face throws in older hosts.
    let pluginManager;
    let pluginNavigation;
    own(ctx.inject(["remote.pluginManager"], (optionalCtx) => {
      // The generated invoker supplies the exact positional arguments:
      // none on 0.2.2-rc.1, one optional options argument on 0.4.0-alpha.1.
      const listing = optionalCtx.get("typert")?.remotes.get("pluginManager/listBundles");
      pluginManager = typeof listing?.invoke === "function"
        ? { listBundles: () => listing.invoke(optionalCtx.remote, {}) }
        : optionalCtx.remote.pluginManager;
      return () => { pluginManager = undefined; };
    }));
    own(ctx.inject(["pluginNavigation"], (optionalCtx) => {
      pluginNavigation = optionalCtx.pluginNavigation;
      return () => { pluginNavigation = undefined; };
    }));

    // SSH resources are a first-class settings section, beside General and
    // Models. Keeping them under Settings → Plugins made an operational
    // inventory look like implementation detail and forced an extra tab click.
    // The header SSH button remains only a terminal visibility toggle.
    own(ctx.slots.inject("settings.section", () =>
      ctx.slots.register(
        {
          name: "settings.section",
          id: "ssh-ops-resources",
          order: 35,
          label: () => hostT("settingsSectionLabel"), // getter: the host menu re-renders it per language change
          locale: NS,
          inject: () => ({ api, credentials: ctx.remote?.credentials, pluginManager, openPluginManager: typeof pluginNavigation?.openBundle === "function" ? () => pluginNavigation?.openBundle("dsh-ssh-ops") : undefined })
        },
        SshResources
      )
    ));

    return async () => {
      await unwind();
    };
  } catch (error) {
    try {
      await unwind();
    } catch (cleanupError) {
      console.error("[dsh-ssh-ops] apply failed and its cleanup failed too:", cleanupError);
    }
    throw error;
  }
}

function SettingsTerminalIcon({ size = 16 }) {
  return <IconTerminal16 size={size} color="currentColor" />;
}

/** Official Sidebar registrations: both stages live under one disposable scope. */
function applySidebarRegistrations(ctx, { api, hostT }) {
  const disposers = [];
  const own = (dispose) => {
    if (typeof dispose === "function") disposers.push(dispose);
    return dispose;
  };
  try {
    // The guide creates pages through the host. The header and connection
    // notifications reveal an existing SSH page in this session first.
    const openSshTab = () => {
      const sidebar = ctx.sidebarRight;
      try {
        const active = sidebar.active?.();
        const sessionId = sidebar.mounted?.getSnapshot();
        const tabId = active?.kind === SSH_TAB_KIND ? active.id
          : sessionId === undefined ? undefined
            : sidebar.openTabs?.getSnapshot().find(tab => tab.sessionId === sessionId && tab.kind === SSH_TAB_KIND)?.tabId;
        if (tabId !== undefined && typeof sidebar.focus === "function") {
          sidebar.focus(tabId);
          if (!sidebar.isExpanded()) sidebar.toggleExpanded?.();
          return;
        }
        sidebar.openTab(SSH_TAB_KIND);
      } catch (error) {
        console.warn("[dsh-ssh-ops] open SSH tab failed:", error?.message ?? error);
      }
    };
    sshUiSetSurfaceOpener(openSshTab);
    own(() => sshUiSetSurfaceOpener(null));
    own(ctx.sidebarRightTabs.register({
      id: SSH_TAB_ID,
      kind: SSH_TAB_KIND,
      multiple: true,
      priority: "extension",
      title: () => hostT("sidebarTabTitle"),
      guide: [{
        id: "new",
        order: 20,
        title: () => hostT("guideTitle"),
        description: () => hostT("guideDescription"),
        icon: IconTerminal16
      }]
    }));
    own(ctx.slots.inject("sidebar.right.pane.tab", () =>
      ctx.slots.register(
        {
          name: "sidebar.right.pane.tab",
          key: SSH_TAB_ID,
          locale: NS,
          inject: () => ({ api, credentials: ctx.remote?.credentials, mountedConversation: ctx.sidebarRight.mounted })
        },
        SshSidebarBody
      )
    ));
    own(ctx.slots.inject("conversation.session.header.actions", () =>
      ctx.slots.register(
        {
          name: "conversation.session.header.actions",
          id: "ssh-ops-tab-action",
          order: 90,
          locale: NS
        },
        function SshSidebarTabAction() {
          return React.createElement(SshTabButtonHost, {
            press: openSshTab,
            isActive: () => {
              try {
                if (!ctx.sidebarRight.isExpanded()) return false;
                return ctx.sidebarRight.active()?.kind === SSH_TAB_KIND;
              } catch {
                return false;
              }
            },
            title: hostT("openSidebarTab"),
            ariaLabel: hostT("sidebarTabTitle"),
            watchActive: true
          });
        }
      )
    ));
    // Watch for Agent connections even when the SSH pane is closed.
    own(startAgentConnectionPoll(api, sshUiAnnounceAgentConnections));
    return () => {
      for (const dispose of disposers.reverse()) dispose();
    };
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose();
    throw error;
  }
}

const SSH_TAB_SELECTOR = '[data-dsh-ssh-ops-tab="true"]';

/**
 * The settings dialog also owns a tablist.  SSH belongs only beside the
 * conversation / trajectory view tabs, never inside Settings → Plugins.
 */
function findConversationTablist() {
  const marked = document.querySelector('[role="tablist"][data-conversation-tabs]');
  if (marked) return marked;
  return [...document.querySelectorAll('[role="tablist"]')].find((tablist) => {
    const text = tablist.textContent?.replace(/\s+/g, " ").trim().toLowerCase() ?? "";
    return (text.includes("对话") && text.includes("轨迹")) // i18n-ignore: sniffs the HOST tab labels
      || (text.includes("conversation") && text.includes("trajectory"));
  });
}

function syncSshTabButton(button, active, { title, activeTitle }) {
  const activeClass = button.dataset.dshSshOpsActiveClass;
  if (activeClass) button.classList.toggle(activeClass, active);
  button.setAttribute("aria-pressed", active ? "true" : "false");
  button.title = active ? (activeTitle ?? title) : title;
  // The copied host tab class carries an underline.  Explicitly control it so
  // SSH only looks selected while its terminal view is actually showing.
  button.style.setProperty(
    "color",
    active ? "var(--dsw-alias-brand, #2d6cdf)" : "var(--dsw-alias-label, currentColor)",
    "important"
  );
  button.style.setProperty(
    "border-bottom-color",
    active ? "var(--dsw-alias-brand, #2d6cdf)" : "transparent",
    "important"
  );
}

/**
 * Shared host for the DOM-injected SSH button in the conversation tab strip.
 * The chat tab strip re-renders constantly during message streaming; the
 * observer only needs to keep one button mounted, so bursts coalesce into at
 * most one scan per animation frame. Behavior (press / active) is injected by
 * the mode-specific caller; the Sidebar mode additionally polls `isActive`,
 * because the Sidebar's layout store is session-scoped and offers no
 * cross-plugin subscription for the small "is my tab showing" read.
 */
function SshTabButtonHost({ press, isActive, title, activeTitle = undefined, ariaLabel, watchActive }) {
  React.useEffect(() => {
    const mount = () => {
      const tablist = findConversationTablist();
      if (!tablist) return;
      // An older plugin client used the first tablist on the page, which can
      // be Settings → Plugins. Remove that stale misplaced control whenever
      // the current client mounts, then keep exactly one in the chat tab bar.
      document.querySelectorAll(SSH_TAB_SELECTOR).forEach((button) => {
        if (!tablist.contains(button)) button.remove();
      });
      let button = /** @type {HTMLButtonElement|null} */ (tablist.querySelector(SSH_TAB_SELECTOR));
      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.dataset.dshSshOpsTab = "true";
        button.textContent = "SSH";
        button.setAttribute("aria-label", ariaLabel);
        // Copy an unselected host tab.  Copying the first tab would also copy
        // its `tabActive` class, whose ::after pseudo-element leaves a bright
        // underline visible even while the SSH view is not showing.
        const inactiveTab = tablist.querySelector('[role="tab"][aria-selected="false"]');
        const fallbackTab = tablist.querySelector('[role="tab"]');
        button.className = inactiveTab?.className ?? fallbackTab?.className.replace(/\S*tabActive\b/g, "").trim() ?? "";
        const selectedTab = tablist.querySelector('[role="tab"][aria-selected="true"]');
        const activeClass = [...(selectedTab?.classList ?? [])].find(
          (className) => /tabActive\b/.test(className) && !button.classList.contains(className)
        );
        if (activeClass) button.dataset.dshSshOpsActiveClass = activeClass;
        tablist.appendChild(button);
      }
      // Assignment (rather than addEventListener) makes remounts idempotent.
      button.onclick = () => press();
      syncSshTabButton(button, isActive(), { title, activeTitle });
    };

    mount();
    let scheduled = false;
    let animationFrame = null;
    let disposed = false;
    const observer = new MutationObserver(() => {
      if (disposed || scheduled) return;
      scheduled = true;
      animationFrame = requestAnimationFrame(() => {
        animationFrame = null;
        scheduled = false;
        if (disposed) return;
        mount();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      disposed = true;
      observer.disconnect();
      if (animationFrame !== null) cancelAnimationFrame(animationFrame);
      document.querySelectorAll(SSH_TAB_SELECTOR).forEach((button) => button.remove());
    };
  }, []);

  React.useEffect(() => {
    if (!watchActive) return undefined;
    const sync = () => {
      document.querySelectorAll(SSH_TAB_SELECTOR).forEach((button) => {
        syncSshTabButton(button, isActive(), { title, activeTitle });
      });
    };
    sync();
    const timer = setInterval(sync, 1000);
    return () => clearInterval(timer);
  }, [watchActive]);

  return null;
}


/**
 * Resolve the stored language choice and keep follow mode tracking the host.
 * Returns a disposer for the optional live subscription.
 */
function syncLanguageWithHost(api, ctx) {
  let disposed = false;
  let unsubscribe = null;
  let pending = false;
  let syncedHostLanguage;
  const applyFollow = async () => {
    if (disposed || pending) return;
    let host = readHostLanguage(ctx.locale);
    if (host === syncedHostLanguage) return;
    pending = true;
    try {
      // Older hosts can still follow the locale in the panel. Only write
      // after reading settings so a failed read can't overwrite a pin.
      const stored = await api.languageGet().catch(() => null);
      if (disposed) return;
      host = readHostLanguage(ctx.locale);
      const pinned = stored?.autoApplySystemLanguage === false;
      const language = pinned ? stored.language : (host ?? stored?.language);
      if (language != null) setLanguage(language);
      if (!stored) return;
      if (!pinned && host !== null && host !== stored.language) {
        await api.languageSave(host);
      }
      syncedHostLanguage = host;
    } catch {
      // Leave a failed save eligible for retry on the next notification.
    } finally {
      pending = false;
      // Unchanged notifications were coalesced, including echoes from our
      // own save. A real switch during that save still needs to be applied.
      if (!disposed && readHostLanguage(ctx.locale) !== host) void applyFollow();
    }
  };
  void applyFollow();
  // Best-effort live follow: the documented face exposes subscribe; older
  // hosts simply re-resolve on the next plugin load.
  try {
    if (typeof ctx.locale?.subscribe === "function") {
      unsubscribe = ctx.locale.subscribe(() => { void applyFollow(); });
    }
  } catch {}
  return () => {
    disposed = true;
    try { unsubscribe?.(); } catch {}
  };
}
