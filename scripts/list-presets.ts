import { createDefaultHost, presets } from "../src/core/preset";

for (const [presetName, preset] of Object.entries(presets)) {
  const result = createDefaultHost().loadPreset(preset);
  const toolNames = result.registry.list().map((tool) => tool.name);

  console.log(`preset: ${presetName}`);
  console.log(`  插件: ${result.loaded.join(", ") || "(无)"}`);
  console.log(`  工具: ${toolNames.join(", ") || "(无)"}`);
  console.log(`  providers: ${preset.providers.join(", ") || "(无)"}`);
  if (result.warnings.length > 0) {
    console.log(`  warnings: ${result.warnings.join(" | ")}`);
  }
}
