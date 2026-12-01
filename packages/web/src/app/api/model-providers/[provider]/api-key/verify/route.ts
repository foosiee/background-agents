import { modelProviderApiKeyProxy } from "@/lib/model-provider-proxy";

const { POST } = modelProviderApiKeyProxy("/api-key/verify", "provider API key verification");

export { POST };
