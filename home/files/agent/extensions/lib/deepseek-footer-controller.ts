import {
  DeepseekFooterComponent,
  createSessionFacade,
  loadHostFooterModules,
  type ExtensionContextLike,
  type FooterModules,
} from "./deepseek-footer.ts";

export const DEEPSEEK_BALANCE_STATUS_KEY = "deepseek-balance";

export interface FooterContextLike extends ExtensionContextLike {
  mode?: string;
  ui?: {
    setStatus?: (key: string, value: string | undefined) => void;
    setFooter?: (factory: ((...args: unknown[]) => unknown) | undefined) => void;
  };
}

export interface FooterControllerOptions {
  getCtx: () => FooterContextLike | undefined;
  getBalanceText: () => string | undefined;
  log: (message: string) => void;
  footerModules?: FooterModules;
  loadFooterModules?: () => Promise<FooterModules>;
}

export interface FooterController {
  ensureCustomFooter(ctx: FooterContextLike): Promise<boolean>;
  restoreBuiltinFooter(ctx?: FooterContextLike): void;
  updateBalanceDisplay(ctx?: FooterContextLike): void;
  requestFooterRender(): void;
}

export function createFooterController(options: FooterControllerOptions): FooterController {
  const sessionFacade = createSessionFacade(options.getCtx);
  let footerModules: FooterModules | undefined;
  let footerModulesPromise: Promise<FooterModules> | undefined;
  let customFooterInstalled = false;
  let customFooterTui: { requestRender?: () => void } | undefined;
  let footerFailureWarned = false;

  function setStatusText(ctx: FooterContextLike | undefined, text: string | undefined): void {
    const ui = (ctx ?? options.getCtx())?.ui;
    if (!ui || typeof ui.setStatus !== "function") return;
    ui.setStatus(DEEPSEEK_BALANCE_STATUS_KEY, text);
  }

  function warnFooterFailure(err: unknown): void {
    if (footerFailureWarned) return;
    footerFailureWarned = true;
    const reason = err instanceof Error ? err.message : String(err);
    options.log(`[deepseek-balance] custom footer unavailable, using status line: ${reason}`);
  }

  function requestFooterRender(): void {
    if (!customFooterInstalled) return;
    customFooterTui?.requestRender?.();
  }

  function updateBalanceDisplay(ctx?: FooterContextLike): void {
    const text = options.getBalanceText();
    if (customFooterInstalled) {
      requestFooterRender();
      return;
    }
    setStatusText(ctx, text);
  }

  async function footerModulesOrThrow(): Promise<FooterModules> {
    if (options.footerModules) {
      footerModules = options.footerModules;
      return footerModules;
    }
    if (footerModules) return footerModules;
    if (!footerModulesPromise) {
      footerModulesPromise = (options.loadFooterModules ?? loadHostFooterModules)().then(
        (modules) => {
          footerModules = modules;
          return modules;
        },
      );
    }
    return footerModulesPromise;
  }

  async function ensureCustomFooter(ctx: FooterContextLike): Promise<boolean> {
    if (customFooterInstalled) return true;
    if (ctx.mode !== "tui") return false;
    const ui = ctx.ui;
    if (!ui || typeof ui.setFooter !== "function") return false;
    try {
      const modules = await footerModulesOrThrow();
      const factory = (tui: unknown, theme: unknown, footerData: unknown) => {
        const footerTheme = theme as { fg: (color: string, text: string) => string };
        const base = new modules.FooterComponent(sessionFacade, footerData);
        customFooterTui = tui as { requestRender?: () => void };
        return new DeepseekFooterComponent({
          base,
          getBalanceText: options.getBalanceText,
          getModelId: () => options.getCtx()?.model?.id,
          getProvider: () => options.getCtx()?.model?.provider,
          themeFgDim: (text) => footerTheme.fg("dim", text),
          utils: {
            visibleWidth: modules.visibleWidth,
            truncateToWidth: modules.truncateToWidth,
          },
        });
      };
      ui.setFooter(factory);
      customFooterInstalled = true;
      ui.setStatus?.(DEEPSEEK_BALANCE_STATUS_KEY, undefined);
      return true;
    } catch (err) {
      customFooterInstalled = false;
      customFooterTui = undefined;
      warnFooterFailure(err);
      return false;
    }
  }

  function restoreBuiltinFooter(ctx?: FooterContextLike): void {
    if (customFooterInstalled) {
      try {
        (ctx ?? options.getCtx())?.ui?.setFooter?.(undefined);
      } catch (err) {
        warnFooterFailure(err);
      }
    }
    customFooterInstalled = false;
    customFooterTui = undefined;
    setStatusText(ctx, undefined);
  }

  return {
    ensureCustomFooter,
    restoreBuiltinFooter,
    updateBalanceDisplay,
    requestFooterRender,
  };
}
