import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { useClientContext } from "@/contexts/ClientContext";
import { supabase } from "@/lib/supabase";
import {
  updatePortfolio,
  type DynamicSaveInput,
  type PortfolioFormData,
} from "@/lib/portfolio";

import { PortfolioForm } from "@/components/portfolio/PortfolioForm";
import { GalleryManager } from "@/components/portfolio/GalleryManager";
import { PortfolioScreenshots } from "@/components/portfolio/PortfolioScreenshots";
import { CategoryTagPanel } from "@/components/portfolio/CategoryTagPanel";
import type { ContentItem, PortfolioDetail, PortfolioItem } from "@/types";

export const Route = createFileRoute("/_cms/portfolio/$id")({
  head: () => ({
    meta: [
      { title: "Edit Portfolio — Bluluma CMS Admin" },
      { name: "description", content: "Edit portfolio item" },
      { property: "og:title", content: "Edit Portfolio — Bluluma CMS Admin" },
      { property: "og:description", content: "Edit portfolio item" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: EditPortfolioPage,
});

function EditPortfolioPage() {
  const { id } = Route.useParams();
  const { selectedClient } = useClientContext();
  const queryClient = useQueryClient();

  const { data: item, isLoading, error } = useQuery({
    queryKey: ["portfolio-item", id, selectedClient?.id],
    queryFn: async () => {
      const { data: contentData, error: contentError } = await supabase
        .from("content_items")
        .select("*")
        .eq("id", id)
        .eq("client_id", selectedClient?.id ?? "")
        .eq("content_type", "portfolio")
        .single();

      if (contentError) throw contentError;

      const { data: detailsData, error: detailsError } = await supabase
        .from("portfolio_details")
        .select("*")
        .eq("content_id", id)
        .single();

      if (detailsError && detailsError.code !== "PGRST116") throw detailsError;

      return {
        ...(contentData as ContentItem),
        portfolio_details: (detailsData as PortfolioDetail | undefined) ?? undefined,
      } as PortfolioItem;
    },
    enabled: !!id && !!selectedClient,
  });

  const handleSave = async (data: PortfolioFormData, dynamic: DynamicSaveInput) => {
    if (!selectedClient) throw new Error("Select a client first");
    await updatePortfolio(id, selectedClient.id, data, dynamic, { preserveFeaturedImage: true, preserveClientName: true });
    await queryClient.invalidateQueries({ queryKey: ["portfolio"] });
    await queryClient.invalidateQueries({ queryKey: ["portfolio-item", id] });
    toast.success(
      data.status === item?.status
        ? "Changes saved"
        : data.status === "published" ? "Published" : "Unpublished — moved to Inbox",
    );
  };


  if (!selectedClient) {
    return (
      <div className="flex items-center justify-center py-20">
        <p className="text-muted-foreground">Select a client to edit portfolio.</p>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }

  if (error || !item) {
    return (
      <div className="flex items-center justify-center py-20">
        <p className="text-destructive">
          {error instanceof Error ? error.message : "Portfolio not found"}
        </p>
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-2xl font-semibold text-foreground">Edit Portfolio</h1>
      <p className="mt-1 text-sm text-muted-foreground">{item.title}</p>

      <div className="mt-6">
        <PortfolioForm client={selectedClient} initialData={item} onSave={handleSave} hideFeaturedImage stickyActions>

      {/* Featured image + project gallery: same media_assets records the importer writes */}
      <div className="mt-6 space-y-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Project Images</h2>
          <p className="text-xs text-muted-foreground">
            Featured Image is the project cover. Gallery holds all additional project images —
            select multiple files at once to upload.
          </p>
        </div>
        <GalleryManager
          contentId={item.id}
          clientId={selectedClient.id}
          featuredImageUrl={item.featured_image_url}
          expectedGalleryCount={item.portfolio_details?.expected_gallery_count ?? null}
        />
      </div>

      {/* Category + tag assignment */}
      <div className="mt-6"><PortfolioScreenshots contentId={item.id} clientId={selectedClient.id} /></div>
      <div className="mt-6">
        <CategoryTagPanel contentId={item.id} clientId={selectedClient.id} />
      </div>

        </PortfolioForm>
      </div>
    </div>
  );
}
