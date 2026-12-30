# LibreOffice launcher

`zcode_libreoffice.py` is the shared launcher the Skills in this plugin call before a
conversion or a recalculation. It needs only the Python standard library (3.9+).

```bash
python3 scripts/zcode_libreoffice.py check
python3 scripts/zcode_libreoffice.py run --timeout 120 -- --convert-to pdf --outdir output input.docx
python3 scripts/zcode_libreoffice.py recalc --timeout 120 workbook.xlsx
```

On every invocation it looks for a managed LibreOffice entry on `PATH`
(`zcode-soffice`), then for a system LibreOffice without a version requirement. It
never installs anything and never creates usage markers. When neither is usable the
Skills fall back to the installation guidance in `skills/<name>/env_setup/`.

`libreoffice-profile/` is the isolated user profile the launcher passes to the
program, including the Basic macro used to recalculate a workbook on save.
