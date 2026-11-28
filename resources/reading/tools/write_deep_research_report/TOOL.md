# write_deep_research_report

Generate a research report from already-read paper digests and optional evidence, and save the report as a Markdown attachment. The writer reads complete digests internally; summarize_readings and digest artifact rereading are not prerequisites.

The tool result returns generation/delivery status, the report character count, and report attachment metadata. It does not return the report body, executive summary, conclusions or open questions. Handles remain available for explicit report inspection or revision. A character count measures text length, not Chinese word count.

After successful generation and delivery, tell the user “报告已生成，共 XXX 字符，见附件。” Do not add a substantive summary or inspect the report unless the user asks for it. Report degraded generation or persistence failure honestly. The runtime delivers the actual report file through its existing runtime_file attachment mechanism.

Inputs support title, language, research_question, a subset of already-read candidate_refs, optional evidence_artifact_refs and resume_report_run_id. No new literature searches or paper reads occur inside this tool.
