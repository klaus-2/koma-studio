import type { AppLocale } from "@/i18n/config";

function fromReasonGroups(groups: ReadonlyArray<readonly [string, ReadonlyArray<string>]>): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [reason, keys] of groups) {
    for (const key of keys) out[key] = reason;
  }
  return out;
}

/**
 * Keys legitimately identical to English across locales (formats, placeholders,
 * acronyms, brand/provider/model identifiers, and universal technical terms).
 * Every entry carries an explicit rationale so real untranslated prose is caught
 * by `src/i18n/untranslated.test.ts`.
 */
export const GLOBAL_ALLOW_IDENTICAL: Readonly<Record<string, string>> = fromReasonGroups([
  ["Product, brand, provider, or ML model identifier", [
    "aio.model.languages.multi", "blogger.post.defaultLabelsPlaceholder", "blogger.title", "brand.name",
    "dashboard.aio.customAi.modelPlaceholderOcr", "dashboard.aio.customAi.modelPlaceholderTranslation", "dashboard.aio.customAi.ocrModelPlaceholder", "dashboard.aio.customAi.translationModelPlaceholder",
    "dashboard.cleaner.modelPlaceholder", "dashboard.dashboardLlm.translationModelPlaceholder", "dashboard.imageEdit.guide.localExamples", "dashboard.imageEdit.guide.worksBothExamples",
    "dashboard.mode.blogger", "dashboard.topbar.brand", "discord.presence.appName", "feed.contact.discord",
    "onboarding.install.cleanProfile.lamaManga", "onboarding.modelsGuide.stackGpu", "resources.communities.platform.discord", "resources.platform.discord",
    "settings.integrations.blogger.clientIdPlaceholder", "settings.integrations.blogger.cloudinaryFetch", "settings.integrations.blogger.defaultLabelsPlaceholder", "settings.integrations.blogger.optimizerCloudinary",
    "settings.integrations.blogger.term.bloggerApiV3", "settings.integrations.blogger.term.googleCloudConsole", "settings.integrations.blogger.term.googleDriveApi", "settings.integrations.blogger.title",
    "settings.integrations.discord.title", "settings.integrations.discordRpc.title", "settings.integrations.discordWebhook", "settings.integrations.imgur.clientIdPlaceholder",
    "settings.integrations.imgur.imageApi", "splitter.sidebar.baseNamePlaceholder", "stitch.sidebar.baseNamePlaceholder", "toolbar.modelSelect.cloudPrefix",
    "watermark.text.placeholder",
  ]],
  ["Technical acronym, unit, or format identifier", [
    "aio.stage.recognizeText.short", "blogger.editor.promptUrl", "blogger.queue.url", "customProvider.field.apiBase",
    "dashboard.aio.aiScope", "dashboard.aio.costEstimate.rateLlm", "dashboard.aio.costEstimate.rateOcr", "dashboard.aio.review.filter.sfx",
    "dashboard.bookSpread.ltr", "dashboard.bookSpread.rtl", "dashboard.cleaner.inspect.ocr", "dashboard.cleaner.mode.aiSfx",
    "dashboard.cleaner.ocr.label", "dashboard.llm.ocr", "dashboard.nav.short.aio", "dashboard.sidebar.supportedFormats",
    "dashboard.stage.recognizeText.short", "dashboard.status.metaOk", "dashboard.topbar.compressionZip", "dashboard.topbar.dpi",
    "dashboard.topbar.optionCbz", "dashboard.topbar.optionJpeg", "dashboard.topbar.optionPdf", "dashboard.topbar.optionPng",
    "dashboard.topbar.optionWebp", "dashboard.topbar.optionZip", "dashboard.tour.preview.upload.formats", "dashboard.translator.ocr",
    "dashboard.translator.processing.aiSfx", "freeProvider.stageOcr", "freeProviderCard.field.apiBase", "freeProviderCard.label.apiBase",
    "freeProviderCard.stage.ocr", "imgur.queue.urlLabel", "modelCard.compat.ramUnit", "modelCard.compat.vramUnit",
    "modelCard.hardware.cpu", "modelCard.hardware.gpu", "modelCard.speed.ok", "modelManager.hardware.gpuCount",
    "modelManager.hardware.ram", "modelManager.hardware.vram", "modelManager.modal.aioFallback", "modelManager.tooltip.gpu",
    "modelManager.tooltip.ram", "modelManager.tooltip.speed.ok", "modelManager.tooltip.vram", "resources.category.ocr",
    "resources.tools.category.ocr", "settings.downloadFormat.jpeg", "settings.downloadFormat.png", "settings.downloadFormat.webp",
    "settings.integrations.blogger.clientId", "settings.integrations.blogger.clientSecret", "settings.integrations.blogger.clientSecretPlaceholder", "settings.integrations.blogger.oauthPlayground",
    "settings.integrations.blogger.term.clientId", "settings.integrations.blogger.term.clientSecret", "settings.integrations.blogger.term.oauthClientId", "settings.integrations.blogger.term.oauthPlayground",
    "settings.integrations.imgur.term.clientId", "settings.theme.noirAccent.hexLabel", "stitch.workspace.zip", "typography.effect.click_ink.label",
    "update.units.gigabytes", "update.units.kilobytes", "update.units.megabytes", "watermark.action.zip",
  ]],
  ["External integration brand or API term", [
    "blogger.post.postLabelsPlaceholder", "blogger.queue.img", "settings.integrations.blogger.cloudName", "settings.integrations.blogger.cloudNamePlaceholder",
    "settings.integrations.blogger.refreshToken", "settings.integrations.blogger.refreshTokenPlaceholder", "settings.integrations.blogger.term.blogId", "settings.integrations.blogger.term.cloudName",
    "settings.integrations.blogger.term.refreshToken", "settings.integrations.discordRpc.preset", "settings.integrations.imgur.authorizationHeaderExample", "settings.integrations.ok",
  ]],
  ["Universal technical or UI term kept identical across locales", [
    "brand.studioSuffix", "dashboard.aio.customAi.apiKeyPlaceholder", "dashboard.aio.review.bilingualOriginal", "dashboard.aio.translation.llm.topP",
    "dashboard.aio.translation.topP", "dashboard.bookSpread.showOriginal", "dashboard.cleaner.pipeline.title", "dashboard.coachmark.aioAuto.stagesAccent",
    "dashboard.coachmark.aioManual.dockAccent", "dashboard.coachmark.cleaner.dockAccent", "dashboard.dashboardLlm.topP", "dashboard.dock.areaSelect.badge",
    "dashboard.dock.areaSelection.btnToAuto", "dashboard.dock.areaSelection.optionAuto", "dashboard.dock.clearPage.badge", "dashboard.dock.clearPaint.badge",
    "dashboard.dock.divider.img", "dashboard.dock.divider.reg", "dashboard.dock.divider.seg", "dashboard.dock.healing.badge",
    "dashboard.dock.paint.badge", "dashboard.dock.paintEraser.badge", "dashboard.dock.resetEdits.badge", "dashboard.dock.segBrush.badge",
    "dashboard.dock.segEraser.badge", "dashboard.dock.wand.badge", "dashboard.footer.runtime.legacy.label", "dashboard.imageEdit.config.quality.4k",
    "dashboard.imageEdit.config.seed", "dashboard.imageEdit.config.topP", "dashboard.nav.subtitle.typesetter", "dashboard.render.aaLabel",
    "dashboard.render.skewXLabel", "dashboard.render.skewYLabel", "dashboard.searchReplace.regex", "dashboard.sections.pipeline",
    "dashboard.status.cloudSuffix", "dashboard.topbar.compressionRaw", "dashboard.topbar.compressionRle", "dashboard.topbar.optionCb7",
    "dashboard.topbar.psdWithMeta", "dashboard.translator.llm.topP", "dashboard.translator.multi", "feed.composer.label.scanlation",
    "feed.contact.instagram", "feed.contact.telegram", "feed.contact.twitter_x", "feed.contact.whatsapp",
    "feed.report.reasons.spam", "feed.roles.cl", "feed.roles.ts", "feed.sidebar.webhookLabelShort",
    "guides.search.keyEscape", "modelCard.badge.nonCommercial", "modelCard.compat.toksUnit", "onboarding.aio.clean.hdCropTitle",
    "onboarding.aio.clean.hdResizeTitle", "onboarding.settings.tabs.runtimeTitle", "ranking.composer.field.sourceLangPlaceholder", "ranking.composer.field.targetLangPlaceholder",
    "renderPreview.iconUppercase", "resources.communities.platform.reddit", "resources.communities.platform.telegram", "resources.communities.platform.wiki",
    "resources.page.shortcutCtrl", "resources.platform.reddit", "settings.cache.actions.vacuum", "settings.theme.family.noir",
    "settings.typography.iconUppercase", "settings.updates.channelBeta", "typography.effect.aah_blush.label", "typography.effect.ahnnn_peach.label",
    "typography.effect.badump_soft.label", "typography.effect.eheheh_whisper.label", "typography.effect.glossy_pop.label", "typography.effect.hoho_ink.label",
    "typography.effect.silence_ink.label", "typography.effect.smiles_outline.label", "typography.effect.smooch_jelly.label", "typography.effect.thump_heavy.label",
    "typography.effect.tremble_brush.label", "update.channel.beta", "watermark.logo.alt", "watermark.panel.logo",
  ]],
  ["Format/placeholder template", [
    "bugReport.attach.fileTooLarge", "dashboard.footer.memory.ram", "dashboard.footer.memory.vram", "splitter.sidebar.suffixPlaceholder",
  ]],
  ["URL, path, CLI flag, or email literal", [
    "dashboard.aio.customAi.apiBasePlaceholder", "feed.contact.placeholder.email", "feed.sidebar.webhookPlaceholder", "login.emailPlaceholder",
    "register.emailPlaceholder", "settings.integrations.discord.webhookPlaceholder", "settings.integrations.translation.libretranslateUrlPlaceholder",
  ]],
]);

/**
 * Locale-specific allow-list for orthographic cognates and technical UI terms
 * whose natural spelling in the target language is byte-identical to English.
 */
export const LOCALE_ALLOW_IDENTICAL: Readonly<
  Partial<Record<AppLocale, Readonly<Record<string, string>>>>
> = {
  "de": fromReasonGroups([
    ["Product, brand, provider, or ML model identifier", [
      "aio.model.auto.option", "dashboard.typography.effect.category.comic", "onboarding.modelsGuide.tierCloud.badge", "settings.integrations.discord.step1",
      "typography.effect.boom_comic.label",
    ]],
    ["Language name matching Unicode CLDR (de-DE) in target locale", [
      "aioStage.lang.af", "aioStage.lang.ceb", "aioStage.lang.gu", "aioStage.lang.hi",
      "aioStage.lang.ig", "aioStage.lang.km", "aioStage.lang.kn", "aioStage.lang.lg",
      "aioStage.lang.ln", "aioStage.lang.mg", "aioStage.lang.ml", "aioStage.lang.mr",
      "aioStage.lang.pa", "aioStage.lang.sd", "aioStage.lang.so", "aioStage.lang.ta",
      "aioStage.lang.te", "aioStage.lang.tl", "aioStage.lang.tn", "aioStage.lang.ur",
      "aioStage.lang.wo", "aioStage.lang.xh", "aioStage.lang.yo", "aioStage.lang.zu",
    ]],
    ["Format/placeholder template", [
      "aio.model.auto.resolved", "aio.model.auto.summary", "aioPreset.autoName", "dashboard.footer.timing.providerCloud",
      "dashboard.topbar.batchStatus", "onboarding.finish.cleanProfileTag", "splitter.workspace.segmentAlt", "splitter.workspace.segmentCard",
      "versionBadge.tooltip",
    ]],
    ["Orthographic cognate or technical term identical in target locale", [
      "auth.noir.serverOnline", "bugReport.details", "bugReport.screenshot.alt", "common.format",
      "common.genres", "common.multi", "common.name", "common.original",
      "common.smart", "common.status", "customProvider.field.name", "dashboard.aio.clean.hdStrategy.original",
      "dashboard.aio.customAi.name", "dashboard.aio.pipeline.snapshot", "dashboard.aio.presets.optional", "dashboard.cleaner.modeTag",
      "dashboard.compareReview.viewOriginal", "dashboard.dashboardLlm.apiKeyPlaceholder", "dashboard.dashboardLlm.original", "dashboard.enhance.format",
      "dashboard.footer.runtime.fallback.label", "dashboard.imageEdit.config.fidelity.low", "dashboard.imageEdit.config.maxTokens", "dashboard.imageEdit.config.quality.1k",
      "dashboard.imageEdit.config.quality.auto", "dashboard.mode.cleaner", "dashboard.mode.typesetter", "dashboard.nav.short.cleaner",
      "dashboard.nav.subtitle.cleaner", "dashboard.render.noteLabel", "dashboard.render.textLabel", "dashboard.topbar.format",
      "dashboard.topbar.inpainted", "dashboard.topbar.navigation", "dashboard.topbar.rankings", "dashboard.topbar.threads",
      "dashboard.translator.processing.standard", "dashboard.translator.workspace.text", "detectionPreview.note", "detectionPreview.text",
      "discord.presence.button.download", "discord.presence.button.website", "discord.presence.rankings.label", "feed.composer.requirements.portfolio",
      "feed.post.showcaseLabel", "feed.report.details", "feed.roles.rd", "feed.tab.moderation",
      "feed.tab.showcase", "freeProviderCard.field.optional", "freeProviderCard.info.label", "freeProviderCard.info.limits",
      "freeProviderCard.label.optional", "freeProviderCard.limits", "legalHub.version", "modelCard.quality.ok",
      "modelDetail.source.cloud",
      "modelDetail.usage.cloud_pipeline", "modelManager.enhance.statusLabel", "modelManager.filters.cloud", "modelManager.filters.roadmap",
      "modelManager.filters.status", "modelManager.hardware.sort.name", "modelManager.tooltip.highlights", "modelManager.tooltip.info",
      "modelManager.tooltip.minimum", "modelManager.tooltip.rich.highlights", "modelManager.tooltip.version", "onboarding.aio.clean.hdOriginalTitle",
      "onboarding.finish.github.badge", "onboarding.settings.tabs.presetsTitle", "onboarding.welcome.badge", "optimizer.config.format",
      "optimizer.presets.webLight", "optimizer.preview.original", "ranking.discover.cloud", "ranking.trend.neutral",
      "renderPreview.horizontal", "renderPreview.radius", "resources.category.communities.label", "resources.category.emotion",
      "resources.category.hosting", "resources.category.typesetting", "resources.communities.platform.forum", "resources.communities.platform.website",
      "resources.communities.title", "resources.fonts.license.openSource", "resources.glossary.category.typesetting", "resources.license.openSource",
      "resources.page.tab.communities", "resources.page.title.accent", "resources.platform.forum", "resources.platform.website",
      "resources.sfx.category.emotion", "resources.toolbox.license.freeware", "resources.toolbox.stage.assets", "resources.toolbox.stage.typesetting",
      "resources.toolbox.stage.upscaling", "resources.tools.category.hosting", "settings.app.updater.build", "settings.app.updater.version",
      "settings.profile.name", "settings.updates.optional", "settings.updates.status", "settings.updates.title",
      "shortcuts.category.global", "shortcuts.category.typesetter", "splitter.sidebar.horizontal", "splitter.sidebar.maximum",
      "splitter.sidebar.minimum", "splitter.sidebar.suffix", "splitter.sidebar.title", "splitter.sidebar.tokensPrefix",
      "splitter.strategy.advancedDesktop", "splitter.strategy.smart", "splitter.workspace.engine", "stitch.sidebar.horizontal",
      "stitch.sidebar.layout", "stitch.sidebar.title", "typography.effect.blam_impact.label", "typography.effect.hah_pop.label",
      "typography.effect.haha_bounce.label", "typography.effect.rattle_jagged.label", "typography.effect.scream_scratch.label", "typography.effect.yawn_soft.label",
      "update.button.details", "versionBadge.beta", "watermark.blend.normal", "watermark.distribution.position",
      "watermark.panel.text", "watermark.preview.original",
    ]],
    ["External integration brand or API term", [
      "blogger.editor.link", "blogger.editor.title",
    ]],
    ["Technical acronym, unit, or format identifier", [
      "feed.composer.social.url",
    ]],
  ]),
  "es": fromReasonGroups([
    ["Language name matching Unicode CLDR (es-ES) in target locale", [
      "aioStage.lang.ceb", "aioStage.lang.ff", "aioStage.lang.ha", "aioStage.lang.hi",
      "aioStage.lang.ig", "aioStage.lang.lg", "aioStage.lang.ln", "aioStage.lang.lo",
      "aioStage.lang.ta", "aioStage.lang.te", "aioStage.lang.ur", "aioStage.lang.xh",
      "aioStage.lang.yo",
    ]],
    ["Orthographic cognate or technical term identical in target locale", [
      "auth.cover.popular", "auth.noir.cap", "common.no", "common.original",
      "dashboard.aio.clean.hdStrategy.original", "dashboard.compareReview.viewOriginal", "dashboard.dashboardLlm.original", "dashboard.dock.areaSelection.btnToSquare",
      "dashboard.dock.areaSelection.optionSquare", "dashboard.dock.config.badge", "dashboard.dock.imageTool.colorLabel", "dashboard.enhance.profile.general",
      "dashboard.footer.runtime.fallback.label", "dashboard.topbar.rankings", "dashboard.translator.workspace.visual", "detectionPreview.manual",
      "feed.composer.sections.roles", "freeProviderCard.info.label", "modelCard.quality.ok", "modelCard.recommended",
      "modelDetail.source.local",
      "modelDetail.usage.offline_local", "modelManager.filters.local", "modelManager.filters.roadmap", "modelManager.hardware.status.manual",
      "modelManager.tooltip.info", "onboarding.aio.clean.hdOriginalTitle", "onboarding.settings.tabs.generalTitle", "onboarding.settings.tabs.presetsTitle",
      "optimizer.presets.social", "optimizer.preview.original", "ranking.discover.local", "ranking.trend.neutral",
      "ranking.trend.points", "renderPreview.circular", "renderPreview.horizontal", "renderPreview.rectangular",
      "renderPreview.vertical", "resources.category.general", "resources.category.roles", "resources.glossary.category.general",
      "resources.glossary.category.roles", "resources.toolbox.license.freeware", "settings.app.updater.status.error", "settings.tabs.general",
      "shortcuts.category.global", "splitter.sidebar.horizontal", "splitter.sidebar.tokensPrefix", "splitter.sidebar.vertical",
      "splitter.strategy.manual", "stitch.sidebar.horizontal", "stitch.sidebar.vertical", "stitch.workspace.baseLabel",
      "typo.actions.toRect", "typo.tools.rect", "typography.effect.blam_impact.label", "typography.effect.hah_pop.label",
      "typography.effect.haha_bounce.label", "typography.effect.scream_scratch.label", "typography.effect.yawn_soft.label", "versionBadge.beta",
      "watermark.blend.normal", "watermark.preview.original", "watermark.shadow.color", "watermark.text.color",
    ]],
    ["Format/placeholder template", [
      "auth.error.generic", "bugReport.attach.totalTooLarge", "dashboard.footer.timing.providerLocal", "modelDetail.trend.down",
      "modelDetail.trend.up", "splitter.sidebar.imagesCount", "stitch.workspace.batchCardDims",
    ]],
    ["External integration brand or API term", [
      "blogger.editor.title", "blogger.editor.visual", "blogger.queue.opt", "settings.integrations.discordRpc.no",
    ]],
    ["Technical acronym, unit, or format identifier", [
      "dashboard.aio.manualScope", "dashboard.status.aioScopeManual", "settings.integrations.imgur.clientIds",
    ]],
    ["Product, brand, provider, or ML model identifier", [
      "toolbar.modelSelect.localPrefix", "typography.effect.boom_comic.label",
    ]],
  ]),
  "fr": fromReasonGroups([
    ["Product, brand, provider, or ML model identifier", [
      "aio.model.auto.option", "toolbar.modelSelect.localPrefix", "typography.effect.boom_comic.label",
    ]],
    ["Language name matching Unicode CLDR (fr-FR) in target locale", [
      "aioStage.lang.af", "aioStage.lang.br", "aioStage.lang.ca", "aioStage.lang.ceb",
      "aioStage.lang.hi", "aioStage.lang.ig", "aioStage.lang.kk", "aioStage.lang.km",
      "aioStage.lang.kn", "aioStage.lang.lg", "aioStage.lang.ln", "aioStage.lang.lo",
      "aioStage.lang.ml", "aioStage.lang.mr", "aioStage.lang.oc", "aioStage.lang.or",
      "aioStage.lang.sd", "aioStage.lang.so", "aioStage.lang.ss", "aioStage.lang.sw",
      "aioStage.lang.tl", "aioStage.lang.tn", "aioStage.lang.wo", "aioStage.lang.xh",
      "aioStage.lang.yi", "aioStage.lang.yo",
    ]],
    ["Format/placeholder template", [
      "aio.status.threads_other", "dashboard.coachmark.progress", "dashboard.footer.batch.chapter", "dashboard.footer.timing.providerCloud",
      "dashboard.footer.timing.providerLocal", "dashboard.status.imagesCount", "guides.home.guidesCountLabel", "splitter.sidebar.imagesCount",
      "splitter.workspace.segmentAlt", "splitter.workspace.segmentCard", "splitter.workspace.segmentsTitle", "stitch.workspace.batchCardDims",
      "stitch.workspace.imagesCount", "versionBadge.tooltip",
    ]],
    ["Orthographic cognate or technical term identical in target locale", [
      "auth.noir.accentConfirm", "banned.permanent", "bugReport.field.contact", "bugReport.field.description",
      "commandPalette.category.pages", "commandPalette.category.styles", "common.format", "common.genres",
      "common.original", "dashboard.aio.clean.hdStrategy.original", "dashboard.aio.cloudPreview.destination", "dashboard.aio.gpuStages.segment",
      "dashboard.aio.pause", "dashboard.aio.presets.description", "dashboard.cleaner.inspect.segments", "dashboard.cleaner.inspect.title",
      "dashboard.cleaner.inspection.title", "dashboard.cleaner.mode.title", "dashboard.cleaner.modeTag", "dashboard.coachmark.download.titleSuffix",
      "dashboard.colorizer.saturation", "dashboard.compareReview.viewOriginal", "dashboard.dashboardLlm.original", "dashboard.enhance.action.source",
      "dashboard.enhance.format", "dashboard.footer.runtime.fallback.label", "dashboard.imageEdit.config.fidelity.low", "dashboard.imageEdit.config.maxTokens",
      "dashboard.imageEdit.config.quality.1k", "dashboard.imageEdit.config.quality.auto", "dashboard.mode.typesetter", "dashboard.nav.group.production",
      "dashboard.status.modeLabel", "dashboard.topbar.compression", "dashboard.topbar.format", "dashboard.topbar.navigation",
      "dashboard.topbar.package", "dashboard.topbar.threads", "dashboard.translator.notes", "dashboard.translator.processing.standard",
      "dashboard.typography.effect.category.impact", "feed.apply.message", "feed.composer.placeholder.chapterLabel", "feed.composer.placeholder.genres",
      "feed.composer.requirements.contact", "feed.composer.requirements.portfolio", "feed.roles.rd", "guides.detail.guides",
      "guides.reader.guides", "legalHub.version", "modelCard.quality.excellent", "modelCard.recommended",
      "modelDetail.info.source",
      "modelDetail.score.label", "modelDetail.source.cloud", "modelDetail.source.local", "modelDetail.usage.cloud_pipeline",
      "modelDetail.usage.offline_local", "modelManager.actions.source", "modelManager.filters.cloud", "modelManager.filters.local",
      "modelManager.installAll.attention", "modelManager.tooltip.description", "modelManager.tooltip.minimum", "modelManager.tooltip.notes",
      "modelManager.tooltip.performance", "modelManager.tooltip.rich.notes", "modelManager.tooltip.rich.performance", "modelManager.tooltip.speed.excellent",
      "modelManager.tooltip.version", "onboarding.aio.clean.hdOriginalTitle", "onboarding.finish.github.badge", "onboarding.settings.tabs.performanceTitle",
      "onboarding.steps.welcome.short", "optimizer.config.format", "optimizer.config.rotation", "optimizer.hero.pages",
      "optimizer.panel.dimensions", "optimizer.presets.archive", "optimizer.preview.dimensions", "optimizer.preview.original",
      "ranking.discover.cloud", "ranking.discover.local", "ranking.filters.allSources", "ranking.filters.sourceLabel",
      "ranking.trend.points", "renderPreview.horizontal", "renderPreview.rotation", "renderPreview.vertical",
      "resources.category.action", "resources.category.impact", "resources.communities.platform.forum", "resources.fonts.collection.license",
      "resources.fonts.license.openSource", "resources.guides.source", "resources.license.commercial", "resources.license.openSource",
      "resources.platform.forum", "resources.sfx.category.action", "resources.sfx.category.impact", "resources.toolbox.license.openSource",
      "settings.app.updater.build", "settings.app.updater.version", "settings.general.language.title", "settings.modePresets.mode",
      "settings.stats.version", "settings.updates.channelStable", "shortcuts.category.global", "shortcuts.category.modes",
      "shortcuts.category.typesetter", "splitter.sidebar.actions", "splitter.sidebar.applyToActive", "splitter.sidebar.direction",
      "splitter.sidebar.horizontal", "splitter.sidebar.maximum", "splitter.sidebar.minimum", "splitter.sidebar.mode",
      "splitter.sidebar.vertical", "splitter.workspace.diagnostics", "splitter.workspace.dimensions", "splitter.workspace.segments",
      "stitch.sidebar.horizontal", "stitch.sidebar.vertical", "stitch.workspace.stats.images", "typo.presets.applyImage",
      "typo.session.title", "typography.effect.blam_impact.label", "typography.effect.break_glitch.label", "typography.effect.flinch_outline.label",
      "typography.effect.hah_pop.label", "typography.effect.haha_bounce.label", "typography.effect.scream_scratch.label", "typography.effect.shake_blur.label",
      "typography.effect.yawn_soft.label", "update.channel.stable", "versionBadge.stable", "watermark.blend.normal",
      "watermark.distribution.position", "watermark.distribution.rotation", "watermark.logo.saturation", "watermark.panel.distribution",
      "watermark.preview.original", "watermark.textAvoidance.zonesFound",
    ]],
    ["External integration brand or API term", [
      "blogger.queue.opt", "blogger.uploadTab",
    ]],
    ["Technical acronym, unit, or format identifier", [
      "settings.integrations.imgur.clientIds",
    ]],
  ]),
  "hi": fromReasonGroups([
    ["Technical acronym, unit, or format identifier", [
      "auth.cover.allInOne", "auth.toolkit.aiClean", "customProvider.field.apiKey", "dashboard.aio.customAi.apiBase",
      "dashboard.aio.manualScope", "dashboard.cleaner.ai.sfxCleaner", "dashboard.dashboardLlm.apiKey", "dashboard.mode.aio",
      "dashboard.status.aioScopeManual", "freeProviderCard.capability.cleanAndAioAi", "freeProviderCard.info.apiBase", "freeProviderCard.info.apiKey",
      "freeProviderCard.label.apiKey", "onboarding.aio.modeAioAi.title",
    ]],
    ["Orthographic cognate or technical term identical in target locale", [
      "auth.cover.cleanRedraw", "dashboard.aio.pipeline.snapshot", "dashboard.cleaner.ai.defaultProvider", "dashboard.cleaner.modeTag",
      "dashboard.cleaner.stats.redraw", "dashboard.footer.runtime.fallback.label", "dashboard.mode.cleaner", "dashboard.mode.proofreader",
      "dashboard.mode.raw", "dashboard.mode.stitch", "dashboard.mode.typesetter", "dashboard.nav.short.cleaner",
      "dashboard.nav.subtitle.aio", "dashboard.nav.subtitle.blogger", "dashboard.nav.subtitle.cleaner", "dashboard.nav.subtitle.enhance",
      "dashboard.nav.subtitle.proofreader", "dashboard.nav.subtitle.raw", "dashboard.nav.subtitle.split", "dashboard.nav.subtitle.stitch",
      "dashboard.render.noteLabel", "dashboard.status.cloudApiSuffix", "dashboard.topbar.inpainted", "detectionPreview.note",
      "feed.composer.placeholder.chapterLabel", "feed.composer.typeShowcase", "feed.roles.pr", "feed.roles.rd",
      "modelCard.recommended", "renderPreview.offsetX", "renderPreview.offsetY", "shortcuts.category.typesetter",
      "watermark.distribution.offsetX", "watermark.distribution.offsetY", "watermark.shadow.offsetY",
    ]],
    ["External integration brand or API term", [
      "blogger.queue.opt", "blogger.uploadSection.outputImg", "settings.integrations.blogger.blogId",
    ]],
    ["Format/placeholder template", [
      "bugReport.attach.totalTooLarge", "renderPreview.shadowBlurSummary", "settings.integrations.imgur.reset",
    ]],
    ["URL, path, CLI flag, or email literal", [
      "bugReport.placeholder.contact", "feed.apply.contactPlaceholder",
    ]],
    ["Product, brand, provider, or ML model identifier", [
      "toolbar.modelSelect.groupCloud",
    ]],
  ]),
  "it": fromReasonGroups([
    ["Format/placeholder template", [
      "aioPreset.autoName", "dashboard.footer.timing.providerCloud", "settings.integrations.imgur.reset", "settings.typographerLibrary.presetsCount_one",
      "stitch.workspace.batchCardTitle",
    ]],
    ["Language name matching Unicode CLDR (it-IT) in target locale", [
      "aioStage.lang.af", "aioStage.lang.ceb", "aioStage.lang.gu", "aioStage.lang.ha",
      "aioStage.lang.hi", "aioStage.lang.ig", "aioStage.lang.km", "aioStage.lang.kn",
      "aioStage.lang.lg", "aioStage.lang.ln", "aioStage.lang.lo", "aioStage.lang.ml",
      "aioStage.lang.mr", "aioStage.lang.or", "aioStage.lang.pa", "aioStage.lang.ps",
      "aioStage.lang.sd", "aioStage.lang.ss", "aioStage.lang.su", "aioStage.lang.sw",
      "aioStage.lang.ta", "aioStage.lang.te", "aioStage.lang.tl", "aioStage.lang.tn",
      "aioStage.lang.ur", "aioStage.lang.wo", "aioStage.lang.xh", "aioStage.lang.yi",
      "aioStage.lang.yo", "aioStage.lang.yue", "aioStage.lang.zu",
    ]],
    ["Orthographic cognate or technical term identical in target locale", [
      "auth.noir.cap", "bugReport.screenshot.alt", "common.account", "common.multi",
      "common.no", "common.smart", "dashboard.aio.pipeline.snapshot", "dashboard.aio.review.kind.overflow",
      "dashboard.cleaner.ai.defaultProvider", "dashboard.dock.config.badge", "dashboard.footer.runtime.fallback.label", "dashboard.imageEdit.config.fidelity.low",
      "dashboard.imageEdit.config.quality.1k", "dashboard.imageEdit.config.quality.auto", "dashboard.mode.typesetter", "dashboard.nav.short.cleaner",
      "dashboard.render.noteLabel", "dashboard.sidebar.workspace", "dashboard.stage.render.short", "dashboard.status.cloudApiSuffix",
      "dashboard.topbar.inpainted", "dashboard.translator.processing.standard", "dashboard.watchFolder.idle", "detectionPreview.note",
      "feed.composer.requirements.portfolio", "feed.composer.sections.media", "feed.composer.social.title", "feed.contact.email",
      "feed.moderation.scope.accountHwid", "freeProviderCard.info.label", "login.email", "login.password",
      "modelCard.quality.ok", "modelDetail.source.cloud", "modelDetail.usage.cloud_pipeline", "modelManager.filters.cloud", "modelManager.filters.roadmap",
      "modelManager.tooltip.info", "onboarding.finish.github.badge", "optimizer.hero.output", "optimizer.panel.output",
      "optimizer.presets.social", "ranking.discover.cloud", "register.email", "register.password",
      "renderPreview.offsetX", "renderPreview.offsetY", "renderPreview.preset", "resources.category.editing",
      "resources.category.hosting", "resources.communities.platform.forum", "resources.communities.results_one", "resources.fonts.license.openSource",
      "resources.license.openSource", "resources.platform.forum", "resources.toolbox.license.freeware", "resources.toolbox.license.openSource",
      "resources.toolbox.stage.upscaling", "resources.tools.category.editing", "resources.tools.category.hosting", "settings.app.updater.build",
      "settings.modePresets.off", "settings.presets.aio.defaultName", "settings.profile.email", "settings.typographerLibrary.padding",
      "splitter.sidebar.preset", "splitter.strategy.advancedDesktop", "stitch.sidebar.layout", "stitch.sidebar.output",
      "stitch.sidebar.title", "stitch.workspace.baseLabel", "stitch.workspace.stats.output", "stitch.workspace.toolboxTitle",
      "typography.effect.blam_impact.label", "typography.effect.hah_pop.label", "typography.effect.haha_bounce.label", "typography.effect.scream_scratch.label",
      "typography.effect.yawn_soft.label", "versionBadge.beta", "watermark.distribution.gapX", "watermark.distribution.gapY",
      "watermark.distribution.offsetX", "watermark.distribution.offsetY", "watermark.distribution.padding", "watermark.header.badge",
      "watermark.panel.output", "watermark.shadow.offsetY", "watermark.text.font",
    ]],
    ["External integration brand or API term", [
      "blogger.editor.link", "blogger.editor.title", "blogger.post.title", "blogger.uploadSection.outputImg",
      "blogger.uploadTab", "settings.integrations.blogger.optimizerTemplate", "settings.integrations.discordRpc.no",
    ]],
    ["Technical acronym, unit, or format identifier", [
      "dashboard.aio.customAi.apiBase", "feed.composer.social.url", "freeProviderCard.info.apiBase",
    ]],
    ["Product, brand, provider, or ML model identifier", [
      "settings.integrations.discord.step1", "toolbar.modelSelect.groupCloud", "typography.effect.boom_comic.label",
    ]],
  ]),
  "ja": fromReasonGroups([
    ["Technical acronym, unit, or format identifier", [
      "freeProviderCard.capability.cleanAndAioAi", "onboarding.aio.modeAioAi.title",
    ]],
    ["Orthographic cognate or technical term identical in target locale", [
      "ranking.trend.points",
    ]],
    ["External integration brand or API term", [
      "settings.integrations.discord.url", "settings.integrations.discord.webhookUrl",
    ]],
  ]),
  "ko": fromReasonGroups([
    ["Technical acronym, unit, or format identifier", [
      "dashboard.aio.customAi.apiBase", "freeProviderCard.capability.cleanAndAioAi", "freeProviderCard.info.apiBase", "onboarding.aio.modeAioAi.title",
    ]],
    ["Orthographic cognate or technical term identical in target locale", [
      "dashboard.render.noteLabel", "detectionPreview.note",
    ]],
  ]),
  "pt": fromReasonGroups([
    ["Product, brand, provider, or ML model identifier", [
      "aio.model.auto.option", "customProvider.field.model", "dashboard.aio.customAi.model", "dashboard.aio.customAi.protocol.openai_chat",
      "dashboard.aio.customAi.protocol.openai_images_edits", "dashboard.stageModelGuide.cleanImage.aot.title", "freeProviderCard.field.modelPlaceholder", "freeProviderCard.info.modelId",
      "toolbar.modelSelect.groupCloud", "toolbar.modelSelect.localPrefix",
    ]],
    ["Language name matching Unicode CLDR (pt-PT) in target locale", [
      "aioStage.lang.ba", "aioStage.lang.ceb", "aioStage.lang.ff", "aioStage.lang.hi",
      "aioStage.lang.ig", "aioStage.lang.km", "aioStage.lang.lg", "aioStage.lang.ln",
      "aioStage.lang.so", "aioStage.lang.te", "aioStage.lang.tn", "aioStage.lang.ur",
      "aioStage.lang.zu",
    ]],
    ["Format/placeholder template", [
      "aio.model.auto.resolved", "aio.model.auto.summary", "aio.status.threads_other", "bugReport.attach.totalTooLarge",
      "dashboard.footer.timing.providerLocal", "imgur.queue.items_one", "modelDetail.trend.down", "modelDetail.trend.up",
      "onboarding.finish.cleanProfileTag", "renderPreview.shadowBlurSummary", "settings.aioPresets.presetCount", "settings.integrations.imgur.reset",
      "settings.typographerLibrary.presetsCount_one", "settings.typographerLibrary.presetsCount_other", "splitter.sidebar.imagesCount", "splitter.sidebar.noise",
      "splitter.sidebar.overlap", "splitter.sidebar.whitespace", "stitch.workspace.batchCardDims",
    ]],
    ["Orthographic cognate or technical term identical in target locale", [
      "aio.pipeline.forward", "aio.pipeline.rewind", "auth.cover.cleanRedraw", "auth.cover.popular",
      "auth.noir.cap", "common.label", "common.manual", "common.multi",
      "common.original", "common.status", "dashboard.aio.clean.hdStrategy.original", "dashboard.aio.customAi.protocol.cloudflare",
      "dashboard.aio.customAi.protocol.fal", "dashboard.aio.customAi.protocol.replicate", "dashboard.aio.customAi.protocol.stability", "dashboard.aio.customAi.title",
      "dashboard.aio.customAi.titleOcr", "dashboard.aio.pipeline.snapshot", "dashboard.cleaner.ai.automaticClean", "dashboard.cleaner.mode.automaticAi",
      "dashboard.cleaner.modeTag", "dashboard.cleaner.stats.redraw", "dashboard.coachmark.aioAuto.configAccent", "dashboard.compareReview.viewOriginal",
      "dashboard.dashboardLlm.crop", "dashboard.dashboardLlm.original", "dashboard.dashboardLlm.resize", "dashboard.dock.areaSelection.btnToSquare",
      "dashboard.dock.areaSelection.optionSquare", "dashboard.dock.config.badge", "dashboard.dock.imageTool.blurLabel", "dashboard.dock.magicWand.healingBtn",
      "dashboard.enhance.modeTag", "dashboard.nav.subtitle.blogger", "dashboard.nav.subtitle.cleaner", "dashboard.nav.subtitle.enhance",
      "dashboard.nav.subtitle.proofreader", "dashboard.nav.subtitle.raw", "dashboard.nav.subtitle.split", "dashboard.nav.subtitle.stitch",
      "dashboard.nav.subtitle.translator", "dashboard.nav.subtitle.watermark", "dashboard.sections.presets", "dashboard.stage.render.short",
      "dashboard.status.cloudApiSuffix", "dashboard.topbar.inpainted", "dashboard.topbar.rankings", "dashboard.topbar.threads",
      "dashboard.tour.preview.welcome.export", "dashboard.tour.preview.welcome.upload", "dashboard.translator.processing.standard", "dashboard.translator.workspace.visual",
      "detectionPreview.manual", "discord.presence.button.download", "discord.presence.rankings.label", "feed.composer.placeholder.chapterLabel",
      "feed.composer.placeholder.genres", "feed.composer.requirements.contact", "feed.composer.requirements.portfolio", "feed.composer.sections.media",
      "feed.composer.sections.roles", "feed.composer.typeShowcase", "feed.contact.placeholder.instagram", "feed.contact.placeholder.twitter_x",
      "feed.moderation.scope.full", "feed.post.showcaseLabel", "feed.roles.pr", "feed.roles.raw",
      "feed.roles.rd", "feed.roles.tl", "feed.tab.showcase", "fillStylePopover.gradient",
      "freeProviderCard.info.label", "freeProviderCard.info.setup", "freeProviderCard.setup", "imgur.queue.altPlaceholder",
      "imgur.queue.keyLabel", "login.email", "modelCard.quality.ok", "modelCard.recommended",
      "modelDetail.score.label", "modelDetail.source.cloud", "modelDetail.source.local", "modelDetail.usage.cloud_pipeline", "modelDetail.usage.offline_local",
      "modelManager.enhance.statusLabel", "modelManager.filters.cloud", "modelManager.filters.local", "modelManager.filters.roadmap",
      "modelManager.filters.status", "modelManager.hardware.status.manual", "modelManager.tooltip.info", "modelManager.tooltip.performance",
      "modelManager.tooltip.rich.performance", "onboarding.aio.clean.hdOriginalTitle", "onboarding.settings.tabs.presetsTitle", "optimizer.presets.social",
      "optimizer.preview.original", "ranking.discover.local", "ranking.filters.allSources", "ranking.table.title",
      "ranking.trend.points", "register.email", "renderPreview.circular", "renderPreview.horizontal",
      "renderPreview.preset", "renderPreview.vertical", "resources.action.download", "resources.category.cleaning",
      "resources.category.hosting", "resources.category.typesetting", "resources.communities.platform.website", "resources.fonts.downloadLabel",
      "resources.glossary.category.cleaning", "resources.glossary.category.typesetting", "resources.platform.website", "resources.toolbox.license.freeware",
      "resources.toolbox.stage.assets", "resources.toolbox.stage.typesetting", "resources.toolbox.stage.upscaling", "resources.tools.action.download",
      "resources.tools.category.hosting", "settings.app.updater.build", "settings.cache.table.freelist", "settings.general.language.title",
      "settings.presets.aio.defaultName", "settings.profile.email", "settings.tabs.presets", "settings.typographerLibrary.padding",
      "settings.updates.channelStable", "settings.updates.status", "splitter.sidebar.horizontal", "splitter.sidebar.preset",
      "splitter.sidebar.recipe", "splitter.sidebar.title", "splitter.sidebar.tokensPrefix", "splitter.sidebar.vertical",
      "splitter.strategy.advancedDesktop", "splitter.strategy.manual", "splitter.workspace.engine", "splitter.workspace.merge",
      "splitter.workspace.whitespace", "stitch.sidebar.center", "stitch.sidebar.end", "stitch.sidebar.horizontal",
      "stitch.sidebar.layout", "stitch.sidebar.start", "stitch.sidebar.title", "stitch.sidebar.vertical",
      "stitch.workspace.baseLabel", "stitch.workspace.stats.preview", "typo.actions.toEllipse", "typo.actions.toRect",
      "typo.presets.title", "typo.queue.multiBubble", "typo.session.image", "typo.session.none",
      "typo.session.selection", "typo.session.title", "typo.snapshots.title", "typo.tag",
      "typo.tools.ellipse", "typo.tools.rect", "update.channel.stable", "versionBadge.beta",
      "watermark.blend.normal", "watermark.distribution.blend", "watermark.distribution.gapX", "watermark.distribution.gapY",
      "watermark.distribution.padding", "watermark.header.badge", "watermark.panel.presets", "watermark.panel.preview",
      "watermark.preview.compare", "watermark.preview.mode", "watermark.preview.original", "watermark.preview.watermark",
      "watermark.text.outline",
    ]],
    ["External integration brand or API term", [
      "blogger.editor.link", "blogger.editor.title", "blogger.editor.visual", "blogger.post.title",
      "blogger.queue.opt", "blogger.uploadTab", "settings.integrations.blogger.blogId", "settings.integrations.blogger.label",
      "settings.integrations.blogger.maxHeight", "settings.integrations.blogger.maxWidth", "settings.integrations.blogger.optimizer", "settings.integrations.blogger.requestsPerUser",
      "settings.integrations.blogger.webApplication",
    ]],
    ["URL, path, CLI flag, or email literal", [
      "bugReport.placeholder.contact", "feed.contact.placeholder.discord", "feed.contact.placeholder.telegram",
    ]],
    ["Technical acronym, unit, or format identifier", [
      "customProvider.field.apiKey", "dashboard.aio.customAi.apiBase", "dashboard.aio.manualScope", "dashboard.cleaner.ai.sfxCleaner",
      "dashboard.cleaner.customTitle", "dashboard.cleaner.settings.hdStrategy", "dashboard.dashboardLlm.apiKey", "dashboard.dashboardLlm.hdStrategy",
      "dashboard.status.aioScopeManual", "dashboard.topbar.ocrOverlay", "discord.presence.idle.state", "feed.composer.social.url",
      "freeProviderCard.info.apiBase", "freeProviderCard.info.apiKey", "freeProviderCard.label.apiKey", "resources.category.sfx-library.label",
      "resources.sfx.title", "settings.integrations.blogger.urlTemplate", "settings.integrations.imgur.clientIds",
    ]],
  ]),
  "pt-br": fromReasonGroups([
    ["Language name matching Unicode CLDR (pt-BR) in target locale", [
      "aioStage.lang.ba", "aioStage.lang.ceb", "aioStage.lang.ff", "aioStage.lang.hi",
      "aioStage.lang.ig", "aioStage.lang.km", "aioStage.lang.ln", "aioStage.lang.ps",
      "aioStage.lang.so", "aioStage.lang.tn", "aioStage.lang.ur", "aioStage.lang.xh",
      "aioStage.lang.zu",
    ]],
    ["Orthographic cognate or technical term identical in target locale", [
      "aio.pipeline.forward", "aio.pipeline.rewind", "auth.cover.cleanRedraw", "auth.cover.popular",
      "auth.noir.cap", "common.label", "common.manual", "common.multi",
      "common.original", "common.status", "dashboard.aio.clean.hdStrategy.original", "dashboard.aio.customAi.protocol.cloudflare",
      "dashboard.aio.customAi.protocol.fal", "dashboard.aio.customAi.protocol.replicate", "dashboard.aio.customAi.protocol.stability", "dashboard.aio.customAi.title",
      "dashboard.aio.customAi.titleOcr", "dashboard.aio.pipeline.snapshot", "dashboard.cleaner.ai.automaticClean", "dashboard.cleaner.mode.automaticAi",
      "dashboard.cleaner.modeTag", "dashboard.cleaner.stats.redraw", "dashboard.coachmark.aioAuto.configAccent", "dashboard.compareReview.viewOriginal",
      "dashboard.dashboardLlm.crop", "dashboard.dashboardLlm.original", "dashboard.dashboardLlm.resize", "dashboard.dock.areaSelection.btnToSquare",
      "dashboard.dock.areaSelection.optionSquare", "dashboard.dock.config.badge", "dashboard.dock.imageTool.blurLabel", "dashboard.dock.magicWand.healingBtn",
      "dashboard.enhance.modeTag", "dashboard.nav.subtitle.blogger", "dashboard.nav.subtitle.cleaner", "dashboard.nav.subtitle.enhance",
      "dashboard.nav.subtitle.proofreader", "dashboard.nav.subtitle.raw", "dashboard.nav.subtitle.split", "dashboard.nav.subtitle.stitch",
      "dashboard.nav.subtitle.translator", "dashboard.nav.subtitle.watermark", "dashboard.sections.presets", "dashboard.stage.render.short",
      "dashboard.status.cloudApiSuffix", "dashboard.topbar.inpainted", "dashboard.topbar.rankings", "dashboard.topbar.threads",
      "dashboard.tour.preview.welcome.export", "dashboard.tour.preview.welcome.upload", "dashboard.translator.processing.standard", "dashboard.translator.workspace.visual",
      "detectionPreview.manual", "discord.presence.button.download", "discord.presence.rankings.label", "feed.composer.placeholder.chapterLabel",
      "feed.composer.placeholder.genres", "feed.composer.requirements.contact", "feed.composer.requirements.portfolio", "feed.composer.sections.media",
      "feed.composer.sections.roles", "feed.composer.typeShowcase", "feed.contact.placeholder.instagram", "feed.contact.placeholder.twitter_x",
      "feed.moderation.scope.full", "feed.post.showcaseLabel", "feed.roles.pr", "feed.roles.raw",
      "feed.roles.rd", "feed.roles.tl", "feed.tab.showcase", "fillStylePopover.gradient",
      "freeProviderCard.info.label", "freeProviderCard.info.setup", "freeProviderCard.setup", "imgur.queue.altPlaceholder",
      "imgur.queue.keyLabel", "login.email", "modelCard.quality.ok", "modelCard.recommended",
      "modelDetail.score.label", "modelDetail.source.cloud", "modelDetail.source.local", "modelDetail.usage.cloud_pipeline", "modelDetail.usage.offline_local",
      "modelManager.enhance.statusLabel", "modelManager.filters.cloud", "modelManager.filters.local", "modelManager.filters.roadmap",
      "modelManager.filters.status", "modelManager.hardware.status.manual", "modelManager.tooltip.info", "modelManager.tooltip.performance",
      "modelManager.tooltip.rich.performance", "onboarding.aio.clean.hdOriginalTitle", "onboarding.settings.tabs.presetsTitle", "optimizer.presets.social",
      "optimizer.preview.original", "ranking.discover.local", "ranking.filters.allSources", "ranking.table.title",
      "ranking.trend.points", "register.email", "renderPreview.circular", "renderPreview.horizontal",
      "renderPreview.preset", "renderPreview.vertical", "resources.action.download", "resources.category.cleaning",
      "resources.category.hosting", "resources.category.typesetting", "resources.communities.platform.website", "resources.fonts.downloadLabel",
      "resources.glossary.category.cleaning", "resources.glossary.category.typesetting", "resources.platform.website", "resources.toolbox.license.freeware",
      "resources.toolbox.stage.assets", "resources.toolbox.stage.typesetting", "resources.toolbox.stage.upscaling", "resources.tools.action.download",
      "resources.tools.category.hosting", "settings.app.updater.build", "settings.cache.table.freelist", "settings.general.language.title",
      "settings.presets.aio.defaultName", "settings.profile.email", "settings.tabs.presets", "settings.typographerLibrary.padding",
      "settings.updates.channelStable", "settings.updates.status", "splitter.sidebar.horizontal", "splitter.sidebar.preset",
      "splitter.sidebar.recipe", "splitter.sidebar.title", "splitter.sidebar.tokensPrefix", "splitter.sidebar.vertical",
      "splitter.strategy.advancedDesktop", "splitter.strategy.manual", "splitter.workspace.engine", "splitter.workspace.merge",
      "splitter.workspace.whitespace", "stitch.sidebar.center", "stitch.sidebar.end", "stitch.sidebar.horizontal",
      "stitch.sidebar.layout", "stitch.sidebar.start", "stitch.sidebar.title", "stitch.sidebar.vertical",
      "stitch.workspace.baseLabel", "stitch.workspace.stats.preview", "typo.actions.toEllipse", "typo.actions.toRect",
      "typo.presets.title", "typo.queue.multiBubble", "typo.session.image", "typo.session.none",
      "typo.session.selection", "typo.session.title", "typo.snapshots.title", "typo.tag",
      "typo.tools.ellipse", "typo.tools.rect", "update.channel.stable", "versionBadge.beta",
      "watermark.blend.normal", "watermark.distribution.blend", "watermark.distribution.gapX", "watermark.distribution.gapY",
      "watermark.distribution.padding", "watermark.header.badge", "watermark.panel.presets", "watermark.panel.preview",
      "watermark.preview.compare", "watermark.preview.mode", "watermark.preview.original", "watermark.preview.watermark",
      "watermark.text.outline",
    ]],
    ["Format/placeholder template", [
      "aio.status.threads_other", "aioPreset.autoName", "bugReport.attach.totalTooLarge", "dashboard.footer.timing.providerLocal",
      "imgur.queue.items_one", "modelDetail.trend.down", "modelDetail.trend.up", "onboarding.finish.cleanProfileTag",
      "renderPreview.shadowBlurSummary", "settings.aioPresets.presetCount", "settings.integrations.imgur.reset", "settings.typographerLibrary.presetsCount_one",
      "settings.typographerLibrary.presetsCount_other", "splitter.sidebar.imagesCount", "splitter.sidebar.noise", "splitter.sidebar.overlap",
      "splitter.sidebar.whitespace", "stitch.workspace.batchCardDims",
    ]],
    ["External integration brand or API term", [
      "blogger.editor.link", "blogger.editor.title", "blogger.editor.visual", "blogger.post.title",
      "blogger.queue.opt", "blogger.uploadTab", "settings.integrations.blogger.blogId", "settings.integrations.blogger.label",
      "settings.integrations.blogger.maxHeight", "settings.integrations.blogger.maxWidth", "settings.integrations.blogger.optimizer", "settings.integrations.blogger.requestsPerUser",
      "settings.integrations.blogger.webApplication",
    ]],
    ["URL, path, CLI flag, or email literal", [
      "bugReport.placeholder.contact", "feed.contact.placeholder.discord", "feed.contact.placeholder.telegram",
    ]],
    ["Technical acronym, unit, or format identifier", [
      "customProvider.field.apiKey", "dashboard.aio.customAi.apiBase", "dashboard.aio.manualScope", "dashboard.cleaner.ai.sfxCleaner",
      "dashboard.cleaner.customTitle", "dashboard.cleaner.settings.hdStrategy", "dashboard.dashboardLlm.apiKey", "dashboard.dashboardLlm.hdStrategy",
      "dashboard.status.aioScopeManual", "dashboard.topbar.ocrOverlay", "discord.presence.idle.state", "feed.composer.social.url",
      "freeProviderCard.info.apiBase", "freeProviderCard.info.apiKey", "freeProviderCard.label.apiKey", "resources.category.sfx-library.label",
      "resources.sfx.title", "settings.integrations.blogger.urlTemplate", "settings.integrations.imgur.clientIds",
    ]],
    ["Product, brand, provider, or ML model identifier", [
      "customProvider.field.model", "dashboard.aio.customAi.model", "dashboard.aio.customAi.protocol.openai_chat", "dashboard.aio.customAi.protocol.openai_images_edits",
      "dashboard.stageModelGuide.cleanImage.aot.title", "freeProviderCard.field.modelPlaceholder", "freeProviderCard.info.modelId", "toolbar.modelSelect.groupCloud",
      "toolbar.modelSelect.localPrefix",
    ]],
  ]),
  "ru": fromReasonGroups([
    ["URL, path, CLI flag, or email literal", [
      "bugReport.placeholder.contact", "feed.apply.contactPlaceholder",
    ]],
  ]),
  "zh": fromReasonGroups([
    ["Technical acronym, unit, or format identifier", [
      "freeProviderCard.capability.cleanAndAioAi",
    ]],
    ["External integration brand or API term", [
      "settings.integrations.blogger.blogId", "settings.integrations.discord.url", "settings.integrations.discord.webhookUrl",
    ]],
  ]),
  "zh-tw": fromReasonGroups([
    ["Technical acronym, unit, or format identifier", [
      "freeProviderCard.capability.cleanAndAioAi",
    ]],
    ["External integration brand or API term", [
      "settings.integrations.blogger.blogId",
    ]],
  ]),
};

const PLACEHOLDER_RE = /\{[a-zA-Z0-9_]+\}/g;
const LATIN_WORD_RE = /[A-Za-z]{2,}/;

export function isIdenticalToEnglishAllowed(
  locale: AppLocale,
  key: string,
  enValue: string,
): boolean {
  const withoutPlaceholders = enValue.replace(PLACEHOLDER_RE, "");
  if (!LATIN_WORD_RE.test(withoutPlaceholders)) {
    return true;
  }
  if (Object.prototype.hasOwnProperty.call(GLOBAL_ALLOW_IDENTICAL, key)) {
    return true;
  }
  const localeMap = LOCALE_ALLOW_IDENTICAL[locale];
  if (localeMap !== undefined && Object.prototype.hasOwnProperty.call(localeMap, key)) {
    return true;
  }
  return false;
}
