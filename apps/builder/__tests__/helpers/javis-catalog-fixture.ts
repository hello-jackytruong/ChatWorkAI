import type { WorkspaceMcpCatalogEntry } from "@/features/agentos/lib/mcp-catalog"

// Public contracts used by the delegated authorization and round-trip tests.
export function loadWorkspaceMcpCatalog(): Promise<WorkspaceMcpCatalogEntry[]> {
  return Promise.resolve([
    {
      method: "POST",
      path: "/v1/bot-fields",
      operationId: "botFields.create",
      tool: "bot_fields_create",
      access: "manage",
      scopes: ["automation"],
      fields: ["name", "type", "value", "description", "folderId"],
      required: ["name", "type"],
    },
    {
      method: "GET",
      path: "/v1/connection-providers",
      operationId: "connectionProviders.list",
      tool: "connection_providers_list",
      access: "read",
      scopes: ["channels", "integrations"],
      fields: ["kind"],
      required: [],
    },
    {
      method: "GET",
      path: "/v1/product-categories",
      operationId: "productCategories.list",
      tool: "product_categories_list",
      access: "read",
      scopes: ["ecommerce"],
      fields: ["name"],
      required: [],
    },
    {
      method: "POST",
      path: "/v1/product-categories",
      operationId: "productCategories.create",
      tool: "product_categories_create",
      access: "manage",
      scopes: ["ecommerce"],
      fields: ["name"],
      required: ["name"],
    },
  ])
}
