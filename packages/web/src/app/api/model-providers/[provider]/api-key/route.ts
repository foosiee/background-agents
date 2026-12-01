import { modelProviderApiKeyProxy } from "@/lib/model-provider-proxy";

const { PUT, PATCH, DELETE } = modelProviderApiKeyProxy("/api-key", "provider API key");

export { PUT, PATCH, DELETE };
