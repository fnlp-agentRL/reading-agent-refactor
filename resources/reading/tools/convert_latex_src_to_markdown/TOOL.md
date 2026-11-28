# convert_latex_src_to_markdown

LaTeX/Tex source conversion tool for archive-based workflows.

Guidance:
- Use only when user explicitly asks for LaTeX/Tex source conversion.
- Keep execution within latex toolchain (`unpack_latex_src` + convert path) unless user requests otherwise.
- Avoid auto-switching to qdrant/web routes when this route is explicitly required.
