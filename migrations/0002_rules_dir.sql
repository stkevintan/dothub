-- Design section 14: rule sets live in rules/<name>.yaml; the single rules file becomes "default".
UPDATE files SET path = 'rules/default.yaml' WHERE space = 'proxy' AND path = 'config/rules.yaml';
UPDATE file_versions SET path = 'rules/default.yaml' WHERE space = 'proxy' AND path = 'config/rules.yaml';
