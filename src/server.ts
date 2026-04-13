import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

type JsonRpcError = {
  code: number;
  message: string;
  data?: {
    mnemonic?: string;
    [key: string]: unknown;
  };
};

type JsonRpcResponse<T> = {
  jsonrpc: "2.0";
  id: string;
  result?: {
    data?: T;
    [key: string]: unknown;
  };
  error?: JsonRpcError;
};

type LoginResponse = {
  access_token: string;
};

type ScenarioCallResponse = {
  call_session_id: number;
};

type CallbackRequest = {
  phone?: string;
  contact?: string;
  deal_id?: string;
  external_id?: string;
  secret?: string;
  first_call?: string;
  switch_at_once?: string | boolean;
  direction?: string;
  employee_message?: string;
  contact_message?: string;
};

type BitrixWebhookPayload = CallbackRequest & {
  auth?: {
    access_token?: string;
    client_endpoint?: string;
    [key: string]: unknown;
  };
  document_id?: string[];
};

const UIS_CALL_API_URL = "https://callapi.uiscom.ru/v4.0";

const config = {
  host: process.env.HOST ?? "127.0.0.1",
  port: Number.parseInt(process.env.PORT ?? "4000", 10),
  bitrixWebhookSecret: process.env.BITRIX_WEBHOOK_SECRET ?? "",
  uisCallApiAccessToken: process.env.UIS_CALL_API_ACCESS_TOKEN ?? "",
  uisCallApiLogin: process.env.UIS_CALL_API_LOGIN ?? "",
  uisCallApiPassword: process.env.UIS_CALL_API_PASSWORD ?? "",
  uisVirtualPhoneNumber: process.env.UIS_VIRTUAL_PHONE_NUMBER ?? "",
  uisScenarioId: Number.parseInt(process.env.UIS_SCENARIO_ID ?? "0", 10),
  bitrixCallbackPhoneField: process.env.BITRIX_CALLBACK_PHONE_FIELD ?? "",
  uisEmployeeMessageTts: process.env.UIS_EMPLOYEE_MESSAGE_TTS ?? "",
  uisContactMessageTts: process.env.UIS_CONTACT_MESSAGE_TTS ?? "",
};

const sendJson = (res: ServerResponse, statusCode: number, payload: unknown) => {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.end(JSON.stringify(payload));
};

const handleCorsPreflight = (req: IncomingMessage, res: ServerResponse) => {
  if (req.method !== "OPTIONS") {
    return false;
  }

  sendJson(res, 204, {});
  return true;
};

const readBody = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];

  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return Buffer.concat(chunks).toString("utf8");
};

const parseBody = (raw: string, contentType: string | undefined): CallbackRequest => {
  if (!raw) {
    return {};
  }

  if (contentType?.includes("application/json")) {
    return JSON.parse(raw) as CallbackRequest;
  }

  if (contentType?.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(raw).entries());
  }

  return {};
};

const parseBitrixFormPayload = (raw: string) => {
  const params = new URLSearchParams(raw);
  const payload: BitrixWebhookPayload = {};
  const auth: Record<string, string> = {};
  const documentId: string[] = [];

  for (const [key, value] of params.entries()) {
    const authMatch = key.match(/^auth\[([^\]]+)\]$/);
    if (authMatch) {
      auth[authMatch[1]] = value;
      continue;
    }

    const documentMatch = key.match(/^document_id\[(\d+)\]$/);
    if (documentMatch) {
      documentId[Number.parseInt(documentMatch[1], 10)] = value;
    }
  }

  if (Object.keys(auth).length > 0) {
    payload.auth = auth;
  }

  if (documentId.length > 0) {
    payload.document_id = documentId;
  }

  return payload;
};

const getHeader = (req: IncomingMessage, name: string) => {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

const secureEqual = (expected: string, actual: string) => {
  const expectedHash = createHash("sha256").update(expected).digest();
  const actualHash = createHash("sha256").update(actual).digest();
  return timingSafeEqual(expectedHash, actualHash);
};

const normalizePhone = (value: string) => {
  const digits = value.replace(/\D+/g, "");

  if (digits.length === 10) {
    return `7${digits}`;
  }

  if (digits.length === 11 && digits.startsWith("8")) {
    return `7${digits.slice(1)}`;
  }

  if (digits.length === 11 && digits.startsWith("7")) {
    return digits;
  }

  return digits;
};

const extractDealId = (params: BitrixWebhookPayload) => {
  const directDealId = params.deal_id?.trim();
  if (directDealId) {
    return directDealId;
  }

  const documentItem = params.document_id?.[2]?.trim();
  if (!documentItem) {
    return "";
  }

  const match = documentItem.match(/DEAL_(\d+)/i);
  return match?.[1] ?? documentItem;
};

const parseBoolean = (value: string | boolean | undefined, fallback: boolean) => {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value !== "string") {
    return fallback;
  }

  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
};

const buildTtsMessage = (value: string | undefined) => {
  const message = value?.trim();
  if (!message) {
    return undefined;
  }

  return {
    type: "tts",
    value: message,
  };
};

const extractPhoneFromValue = (value: unknown) => {
  if (typeof value === "string") {
    return normalizePhone(value);
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        const phone = normalizePhone(item);
        if (phone.length >= 11) {
          return phone;
        }
      }

      if (item && typeof item === "object") {
        const candidate =
          "VALUE" in item && typeof item.VALUE === "string" ? item.VALUE : "";
        const phone = normalizePhone(candidate);
        if (phone.length >= 11) {
          return phone;
        }
      }
    }
  }

  return "";
};

const uisFetch = async <T>(payload: Record<string, unknown>) => {
  const response = await fetch(UIS_CALL_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
    },
    body: JSON.stringify(payload),
  });

  const text = await response.text();
  let body: JsonRpcResponse<T> | Record<string, unknown> | null = null;

  try {
    body = text ? (JSON.parse(text) as JsonRpcResponse<T>) : null;
  } catch {
    body = { raw: text };
  }

  return {
    ok: response.ok,
    status: response.status,
    body,
  };
};

const getAccessToken = async () => {
  if (config.uisCallApiAccessToken) {
    return {
      accessToken: config.uisCallApiAccessToken,
      authMode: "access_token",
    };
  }

  if (!config.uisCallApiLogin || !config.uisCallApiPassword) {
    throw new Error(
      "Set UIS_CALL_API_ACCESS_TOKEN or pair UIS_CALL_API_LOGIN / UIS_CALL_API_PASSWORD.",
    );
  }

  const response = await uisFetch<LoginResponse>({
    jsonrpc: "2.0",
    id: `login-${Date.now()}`,
    method: "login.user",
    params: {
      login: config.uisCallApiLogin,
      password: config.uisCallApiPassword,
    },
  });

  const accessToken =
    (response.body as JsonRpcResponse<LoginResponse> | null)?.result?.data?.access_token;

  if (!response.ok || !accessToken) {
    throw new Error(
      `UIS login.user failed with status ${response.status}: ${JSON.stringify(response.body)}`,
    );
  }

  return {
    accessToken,
    authMode: "login.user",
  };
};

const resolveBitrixPhone = async (params: BitrixWebhookPayload, dealId: string) => {
  const auth = params.auth;
  const accessToken = auth?.access_token;
  const clientEndpoint = auth?.client_endpoint;

  if (!dealId || !accessToken || !clientEndpoint) {
    return "";
  }

  const endpoint = clientEndpoint.endsWith("/") ? clientEndpoint : `${clientEndpoint}/`;
  const methodUrl = `${endpoint}crm.deal.get.json?auth=${encodeURIComponent(accessToken)}`;

  const response = await fetch(methodUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    },
    body: new URLSearchParams({ id: dealId }).toString(),
  });

  const body = (await response.json()) as {
    result?: Record<string, unknown>;
    error?: string;
    error_description?: string;
  };

  if (!response.ok || body.error || !body.result) {
    throw new Error(`Bitrix crm.deal.get failed: ${JSON.stringify(body)}`);
  }

  const preferredField = config.bitrixCallbackPhoneField.trim();
  if (preferredField) {
    const preferredPhone = extractPhoneFromValue(body.result[preferredField]);
    if (preferredPhone) {
      return preferredPhone;
    }
  }

  const fallbackFields = [
    "PHONE",
    "UF_CRM_PHONE",
    "UF_CRM_CALLBACK_PHONE",
    "UF_CRM_CLIENT_PHONE",
  ];

  for (const fieldName of fallbackFields) {
    const phone = extractPhoneFromValue(body.result[fieldName]);
    if (phone) {
      return phone;
    }
  }

  return "";
};

const server = createServer(async (req, res) => {
  try {
    if (handleCorsPreflight(req, res)) {
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        service: "uis-bitrix-callback-webhook",
      });
      return;
    }

    if (pathname !== "/integrations/uis-callback") {
      sendJson(res, 404, {
        ok: false,
        error: "not_found",
      });
      return;
    }

    if (req.method !== "GET" && req.method !== "POST") {
      sendJson(res, 405, {
        ok: false,
        error: "method_not_allowed",
      });
      return;
    }

    if (!config.bitrixWebhookSecret) {
      sendJson(res, 500, {
        ok: false,
        error: "misconfigured",
        message: "BITRIX_WEBHOOK_SECRET is not configured.",
      });
      return;
    }

    if (!config.uisVirtualPhoneNumber || !config.uisScenarioId) {
      sendJson(res, 500, {
        ok: false,
        error: "misconfigured",
        message: "UIS_VIRTUAL_PHONE_NUMBER and UIS_SCENARIO_ID must be configured.",
      });
      return;
    }

    const rawBody = req.method === "POST" ? await readBody(req) : "";
    const contentType = getHeader(req, "content-type");
    const parsedBody = parseBody(rawBody, contentType);
    const bitrixPayload =
      contentType?.includes("application/x-www-form-urlencoded")
        ? parseBitrixFormPayload(rawBody)
        : {};

    const params: BitrixWebhookPayload = {
      ...Object.fromEntries(url.searchParams.entries()),
      ...parsedBody,
      ...bitrixPayload,
    };

    const providedSecret =
      params.secret?.trim() ?? getHeader(req, "x-callback-secret")?.trim() ?? "";

    if (!providedSecret || !secureEqual(config.bitrixWebhookSecret, providedSecret)) {
      sendJson(res, 403, {
        ok: false,
        error: "forbidden",
        message: "Invalid secret.",
      });
      return;
    }

    const dealId = extractDealId(params);
    const rawPhone = params.phone ?? params.contact ?? "";
    let contact = normalizePhone(rawPhone);

    if ((!contact || contact.length < 11) && dealId) {
      contact = await resolveBitrixPhone(params, dealId);
    }

    if (!contact || contact.length < 11) {
      sendJson(res, 400, {
        ok: false,
        error: "invalid_phone",
        message:
          "Phone was not found. Pass phone/contact explicitly or configure BITRIX_CALLBACK_PHONE_FIELD.",
        dealId: dealId || null,
      });
      return;
    }

    const { accessToken, authMode } = await getAccessToken();
    const firstCall =
      params.first_call?.trim() === "contact" ? "contact" : "employee";
    const switchAtOnce = parseBoolean(params.switch_at_once, false);
    const direction = params.direction?.trim() === "out" ? "out" : "in";
    const externalId =
      params.external_id?.trim() ||
      (dealId ? `bitrix_deal_${dealId}` : `manual_${Date.now()}`);

    const employeeMessage =
      buildTtsMessage(params.employee_message) ?? buildTtsMessage(config.uisEmployeeMessageTts);
    const contactMessage =
      buildTtsMessage(params.contact_message) ?? buildTtsMessage(config.uisContactMessageTts);

    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      id: externalId,
      method: "start.scenario_call",
      params: {
        access_token: accessToken,
        virtual_phone_number: config.uisVirtualPhoneNumber,
        scenario_id: config.uisScenarioId,
        contact,
        first_call: firstCall,
        switch_at_once: switchAtOnce,
        direction,
        external_id: externalId,
      },
    };

    if (employeeMessage) {
      (payload.params as Record<string, unknown>).employee_message = employeeMessage;
    }

    if (contactMessage) {
      (payload.params as Record<string, unknown>).contact_message = contactMessage;
    }

    const response = await uisFetch<ScenarioCallResponse>(payload);
    const parsed = response.body as JsonRpcResponse<ScenarioCallResponse> | null;
    const callSessionId = parsed?.result?.data?.call_session_id;

    if (!response.ok || parsed?.error || !callSessionId) {
      sendJson(res, 502, {
        ok: false,
        error: "uis_call_failed",
        details: response.body,
      });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      contact,
      dealId: dealId || null,
      externalId,
      callSessionId,
      authMode,
    });
  } catch (error) {
    sendJson(res, 500, {
      ok: false,
      error: "internal_error",
      message: error instanceof Error ? error.message : "Unexpected error.",
    });
  }
});

server.listen(config.port, config.host, () => {
  console.log(
    `[uis-bitrix-callback-webhook] listening on http://${config.host}:${config.port}`,
  );
});
