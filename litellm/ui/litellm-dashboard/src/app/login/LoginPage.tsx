"use client";

import { useLogin } from "@/app/(dashboard)/hooks/login/useLogin";
import { useUIConfig } from "@/app/(dashboard)/hooks/uiConfig/useUIConfig";
import LoadingScreen from "@/components/common_components/LoadingScreen";
import {
  exchangeLoginCode,
  getProxyBaseUrl,
  getServingProxyBaseUrl,
  getRuntimeBackendBaseUrl,
  switchToWorkerUrl,
} from "@/components/networking";
import { FormField } from "@/components/shared/form/FormField";
import { Field, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { UiLoadingSpinner } from "@/components/ui/ui-loading-spinner";
import { useZodForm } from "@/lib/forms/useZodForm";
import { clearTokenCookies, getCookieFromDocument } from "@/utils/cookieUtils";
import { isJwtExpired } from "@/utils/jwtUtils";
import { consumeReturnUrl, getLoginUrl, getReturnUrl, isValidReturnUrl } from "@/utils/returnUrlUtils";
import { navigateToUiPage } from "@/utils/uiNavigation";
import { X } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { Control } from "react-hook-form";
import { Trans, useTranslation } from "react-i18next";
import { z } from "zod";
import { useWorker } from "@/hooks/useWorker";
import i18n from "@/i18n/i18n";
import { uiHref } from "@/utils/uiHref";
import { productNames } from "@/i18n/untranslated/productNames";
import { cn } from "@/lib/cva.config";

import { LoginShell } from "./LoginBackdrop";
import styles from "./LoginPage.module.css";

const loginSchema = z.object({
  username: z.string().min(1, { error: () => i18n.t("login.schema.usernameRequired") }),
  password: z.string().min(1, { error: () => i18n.t("login.schema.passwordRequired") }),
});

type LoginFormValues = z.infer<typeof loginSchema>;

function LoginLogoImage({ sources, dark }: { sources: string[]; dark: boolean }) {
  const [failed, setFailed] = useState<string[]>([]);
  const src = sources.find((source) => !failed.includes(source)) ?? sources[sources.length - 1];
  return (
    <img
      src={src}
      alt={productNames.liteLLM}
      onError={() => setFailed((urls) => (urls.includes(src) ? urls : [...urls, src]))}
      className={cn("h-10 w-auto max-w-full object-contain", dark ? "hidden dark:block" : "dark:hidden")}
    />
  );
}

export function LoginLogo({ proxyBaseUrl }: { proxyBaseUrl?: string }) {
  const bundled = uiHref("assets/logos/litellm_logo.png");
  const bundledDark = uiHref("assets/logos/litellm_logo_dark.png");
  const served = proxyBaseUrl !== undefined;
  return (
    <div className="flex justify-center">
      <LoginLogoImage sources={served ? [`${proxyBaseUrl}/get_image`, bundled] : [bundled]} dark={false} />
      <LoginLogoImage sources={served ? [`${proxyBaseUrl}/get_image?theme=dark`, bundledDark] : [bundledDark]} dark />
    </div>
  );
}

function BrandMark() {
  return <img src={uiHref("assets/logos/litellm_logo.png")} alt={productNames.liteLLM} className={styles.brand} />;
}

function SsoEnabledNotice() {
  const { t } = useTranslation();
  const [dismissed, setDismissed] = useState(false);

  if (dismissed) {
    return null;
  }

  return (
    <div className={styles.notice}>
      <button
        type="button"
        className={styles.noticeClose}
        aria-label={t("login.ssoNotice.close")}
        onClick={() => setDismissed(true)}
      >
        <X className="size-3.5" />
      </button>
      <p className={styles.noticeBody}>
        <Trans
          i18nKey="login.ssoNotice.title"
          components={{
            setting: <code className={styles.code}>AUTO_REDIRECT_UI_LOGIN_TO_SSO=true</code>,
          }}
        />
      </p>
    </div>
  );
}

function PasswordField({ control, disabled }: { control: Control<LoginFormValues>; disabled: boolean }) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState(false);
  const toggleLabel = revealed ? t("shared.passwordInput.hide") : t("shared.passwordInput.show");

  return (
    <FormField control={control} name="password" label={t("login.form.password.label")} className={styles.field}>
      {({ ref, ...field }) => (
        <>
          <input
            {...field}
            ref={ref}
            type={revealed ? "text" : "password"}
            placeholder=" "
            autoComplete="current-password"
            disabled={disabled}
            className={`${styles.input} ${styles.inputToggle}`}
          />
          <button
            type="button"
            className={styles.reveal}
            disabled={disabled}
            onClick={() => setRevealed((current) => !current)}
          >
            {toggleLabel}
          </button>
        </>
      )}
    </FormField>
  );
}

function LoginPageContent() {
  const { t } = useTranslation();
  const [isLoading, setIsLoading] = useState(true);
  const { data: uiConfig, isLoading: isConfigLoading } = useUIConfig();
  const loginMutation = useLogin();
  const { workers, selectWorker } = useWorker();
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
  const workerFieldId = useId();
  const form = useZodForm(loginSchema, { defaultValues: { username: "", password: "" } });

  // Pre-select worker from URL param (e.g. /ui/login?worker=team-b)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const workerParam = params.get("worker");
    if (workerParam) {
      setSelectedWorkerId(workerParam);
    }
  }, []);

  useEffect(() => {
    if (isConfigLoading) {
      return;
    }

    // Check if admin UI is disabled
    if (uiConfig && uiConfig.admin_ui_disabled) {
      setIsLoading(false);
      return;
    }

    // Cross-origin SSO: worker redirected back with a single-use code.
    // Exchange it for the JWT via the worker's /v3/login/exchange endpoint.
    const params = new URLSearchParams(window.location.search);
    const rawSsoCode = params.get("code");
    // Validate the SSO code is a plausible OAuth authorization code (alphanumeric
    // plus common URL-safe chars) so that arbitrary user input cannot trigger the
    // exchange endpoint.
    const ssoCode = rawSsoCode && /^[a-zA-Z0-9._~+/=-]+$/.test(rawSsoCode) ? rawSsoCode : null;
    if (ssoCode) {
      const rawWorkerUrl = localStorage.getItem("litellm_worker_url");
      // Validate the stored worker URL: only allow http(s) URLs.
      const workerUrl = rawWorkerUrl && /^https?:\/\/.+/.test(rawWorkerUrl) ? rawWorkerUrl : null;
      exchangeLoginCode(ssoCode, workerUrl).then(() => {
        params.delete("code");
        const cleanSearch = params.toString();
        window.history.replaceState(null, "", window.location.pathname + (cleanSearch ? `?${cleanSearch}` : ""));
        window.location.replace("/ui/?login=success");
      });
      return;
    }

    // If switching workers on a control plane, clear the old token and show login
    const switchingWorker = params.has("worker");
    if (switchingWorker && uiConfig?.is_control_plane) {
      clearTokenCookies();
      setIsLoading(false);
      return;
    }

    const rawToken = getCookieFromDocument("token");
    if (rawToken && !isJwtExpired(rawToken)) {
      // User already logged in - redirect to return URL or default
      navigateToUiPage(consumeReturnUrl(getRuntimeBackendBaseUrl()) ?? "/ui", true);
      return;
    }

    if (uiConfig && uiConfig.auto_redirect_to_sso) {
      // For SSO, pass the return URL to the SSO endpoint
      const returnUrl = getReturnUrl();
      let ssoUrl = `${getProxyBaseUrl()}/sso/key/generate`;
      if (returnUrl && isValidReturnUrl(returnUrl)) {
        ssoUrl += `?redirect_to=${encodeURIComponent(returnUrl)}`;
      }
      window.location.assign(ssoUrl);
      return;
    }

    setIsLoading(false);
  }, [isConfigLoading, uiConfig]);

  const handleSubmit = ({ username, password }: LoginFormValues) => {
    // If a worker is selected, point proxyBaseUrl at it before login
    const selectedWorker = workers.find((w) => w.worker_id === selectedWorkerId);
    if (selectedWorker) {
      switchToWorkerUrl(selectedWorker.url);
    }

    loginMutation.mutate(
      { username, password, useV3: !!selectedWorker },
      {
        onSuccess: (data) => {
          // Update the worker context with the selected worker
          if (selectedWorker) {
            selectWorker(selectedWorker.worker_id);
            // Stay on the CP's UI — proxyBaseUrl already points at the worker
            navigateToUiPage("/ui/?login=success");
          } else {
            // Normal (non-control-plane) login — follow the server's redirect
            navigateToUiPage(consumeReturnUrl(getRuntimeBackendBaseUrl()) ?? data.redirect_url);
          }
        },
        onError: () => {
          // Reset proxyBaseUrl on login failure
          if (selectedWorker) {
            switchToWorkerUrl(null);
          }
        },
      },
    );
  };

  const error = loginMutation.error instanceof Error ? loginMutation.error.message : null;
  const isLoginLoading = loginMutation.isPending;

  if (isConfigLoading || isLoading) {
    return <LoadingScreen />;
  }

  // Show disabled message if admin UI is disabled
  if (uiConfig && uiConfig.admin_ui_disabled) {
    return (
      <LoginShell caption={t("login.visual.caption")}>
        <div className={styles.form}>
          <BrandMark />
          <h1 className={styles.title}>{t("login.adminDisabled.title")}</h1>
          <div role="alert" className={styles.notice} data-tone="error">
            <p className={styles.noticeBody}>{t("login.adminDisabled.description")}</p>
            <p className={styles.noticeBody}>
              <code className={styles.code}>DISABLE_ADMIN_UI=False</code>
            </p>
          </div>
        </div>
      </LoginShell>
    );
  }

  return (
    <LoginShell caption={t("login.visual.caption")}>
      <div className={styles.form}>
        <BrandMark />

        <h1 className={styles.title}>{t("login.form.title")}</h1>
        <p className={styles.subtitle}>{t("login.form.subtitle")}</p>

        <TooltipProvider>
          {!uiConfig?.hide_default_credentials_hint && (
            <div className={styles.notice}>
              <span className={styles.noticeTitle}>{t("login.form.defaultCredentials.title")}</span>
              <p className={styles.noticeBody}>
                <Trans
                  i18nKey="login.form.defaultCredentials.body"
                  components={{
                    username: <code className={styles.code}>admin</code>,
                    masterkey: <code className={styles.code}>MASTER_KEY</code>,
                  }}
                />
              </p>
              <p className={styles.noticeBody}>
                <Trans
                  i18nKey="login.form.defaultCredentials.help"
                  components={{
                    docs: <a href="https://docs.litellm.ai/docs/proxy/ui" target="_blank" rel="noopener noreferrer" />,
                  }}
                />
              </p>
            </div>
          )}

          {error && (
            <div role="alert" className={styles.notice} data-tone="error">
              {error}
            </div>
          )}

          <form onSubmit={form.handleSubmit(handleSubmit)}>
            {uiConfig?.is_control_plane && workers.length > 0 && (
              <Field className={styles.fieldStatic}>
                <FieldLabel htmlFor={workerFieldId} className={styles.staticLabel}>
                  {t("login.form.worker.label")}
                </FieldLabel>
                <Select
                  items={workers.map((worker) => ({ label: worker.name, value: worker.worker_id }))}
                  value={selectedWorkerId}
                  onValueChange={(value: string | null) => setSelectedWorkerId(value)}
                >
                  <SelectTrigger id={workerFieldId} className={styles.selectTrigger}>
                    <SelectValue placeholder={t("login.form.worker.placeholder")} />
                  </SelectTrigger>
                  <SelectContent>
                    {workers.map((worker) => (
                      <SelectItem key={worker.worker_id} value={worker.worker_id}>
                        {worker.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}

            <FormField
              control={form.control}
              name="username"
              label={t("login.form.username.label")}
              className={styles.field}
            >
              {({ ref, ...field }) => (
                <input
                  {...field}
                  ref={ref}
                  type="text"
                  placeholder=" "
                  autoComplete="username"
                  disabled={isLoginLoading}
                  className={styles.input}
                />
              )}
            </FormField>

            <PasswordField control={form.control} disabled={isLoginLoading} />

            <div className={styles.actions}>
              <button
                type="submit"
                className={`${styles.button} ${styles.primary}`}
                disabled={isLoginLoading}
                data-loading={isLoginLoading}
              >
                {isLoginLoading && (
                  <UiLoadingSpinner className="size-4" role="img" aria-label={t("login.form.loading")} />
                )}
                {isLoginLoading ? t("login.form.submitting") : t("login.form.submit")}
              </button>

              {!uiConfig?.sso_configured ? (
                <Tooltip>
                  <TooltipTrigger render={<span className="block w-full" />}>
                    <button type="button" className={`${styles.button} ${styles.secondary}`} disabled>
                      {t("login.form.sso")}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{t("login.form.ssoUnavailable")}</TooltipContent>
                </Tooltip>
              ) : (
                <button
                  type="button"
                  className={`${styles.button} ${styles.secondary}`}
                  disabled={isLoginLoading || (!!selectedWorkerId && workers.length === 0)}
                  onClick={() => {
                    const selectedWorker = workers.find((w) => w.worker_id === selectedWorkerId);
                    if (selectedWorker) {
                      // Store worker selection so useWorker hook restores it after redirect
                      localStorage.setItem("litellm_selected_worker_id", selectedWorkerId!);
                      switchToWorkerUrl(selectedWorker.url);
                    }
                    // SSO on the worker (or this instance if no worker), always
                    // include return_to so the callback redirects back here
                    const ssoBase = selectedWorker?.url ?? getProxyBaseUrl();
                    const returnTo = encodeURIComponent(getLoginUrl(window.location.origin));
                    window.location.assign(`${ssoBase}/sso/key/generate?return_to=${returnTo}`);
                  }}
                >
                  {t("login.form.sso")}
                </button>
              )}
            </div>
          </form>
        </TooltipProvider>

        {uiConfig?.sso_configured && <SsoEnabledNotice />}
      </div>
    </LoginShell>
  );
}

export default function LoginPage() {
  return <LoginPageContent />;
}
