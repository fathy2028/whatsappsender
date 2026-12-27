import { useState } from "react";
import { useParams } from "react-router-dom";
import { useMutation, useQuery } from "react-query";
import { toast } from "react-toastify";
import axios from "axios";
import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import TextField from "@mui/material/TextField";
import Divider from "@mui/material/Divider";
import EmailRoundedIcon from "@mui/icons-material/EmailRounded";
import AlternateEmailRoundedIcon from "@mui/icons-material/AlternateEmailRounded";
import ChatBubbleRoundedIcon from "@mui/icons-material/ChatBubbleRounded";
import SubjectRoundedIcon from "@mui/icons-material/SubjectRounded";
import OutboxRoundedIcon from "@mui/icons-material/OutboxRounded";
import PageShell from "../components/PageShell";
import GlassCard from "../components/GlassCard";
import NumbersInput from "../components/NumbersInput";
import AttachmentsInput from "../components/AttachmentsInput";
import JobProgress from "../components/JobProgress";
import SubmitButton from "../components/SubmitButton";
import { parseNumbers } from "../utils/numbers";
import { EMAIL_DELAY_S, estimateRange } from "../utils/format";
import { getEmailStatus, sendBulkEmail } from "../api/api";
import { tokens } from "../theme";

const ACCENT = tokens.amber;

function BulkEmailPage() {
  const { username } = useParams();
  const [raw, setRaw] = useState("");
  const [from, setFrom] = useState("");
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [jobId, setJobId] = useState<string | null>(null);

  // The backend lower-cases and de-duplicates the same way.
  const emails = [...new Set(parseNumbers(raw).map((e) => e.toLowerCase()))];

  const { data: status } = useQuery("email status", getEmailStatus);
  // Empty means the server's default sender.
  const sender = from.trim() || status?.defaultSender || "";
  const fromInvalid = !!from.trim() && !/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(from.trim());

  const mutation = useMutation(sendBulkEmail, {
    onSuccess: (res) => {
      setJobId(res.jobId);
      toast.success(`Emailing ${emails.length} recipient(s)`);
    },
    onError: (err) => {
      const msg = axios.isAxiosError(err) ? err.response?.data?.message : undefined;
      toast.error(msg || "Could not start the email campaign");
    },
  });

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!emails.length) {
      toast.error("Add at least one email address");
      return;
    }
    if (fromInvalid) {
      toast.error("The From address isn't a valid email");
      return;
    }
    if (!subject.trim()) {
      toast.error("Write a subject first");
      return;
    }
    if (!message.trim() && files.length === 0) {
      toast.error("Write a message or attach a file");
      return;
    }
    mutation.mutate({ username: username!, emails, from: from.trim(), subject, message, files });
  };

  return (
    <PageShell
      title="Bulk Email"
      subtitle="Send the same email to a whole list of addresses. Each recipient gets their own copy and never sees the rest of the list."
      icon={EmailRoundedIcon}
      accent={ACCENT}
      badge="Email"
    >
      <GlassCard topAccent className="anim-fade-up d-2" component="form" onSubmit={handleSubmit}>
        {status && !status.configured && (
          <Box
            sx={{
              mb: 3,
              p: 2,
              borderRadius: "13px",
              background: "rgba(244,63,94,.08)",
              border: "1px solid rgba(244,63,94,.25)",
            }}
          >
            <Typography sx={{ fontSize: "0.86rem", color: tokens.rose, fontWeight: 600 }}>
              Email isn't set up on the server yet — add SMTP_HOST, SMTP_USER and SMTP_PASS to .env.
            </Typography>
          </Box>
        )}

        <NumbersInput
          value={raw}
          onChange={setRaw}
          rows={7}
          unit="email"
          icon={AlternateEmailRoundedIcon}
          placeholder={"customer1@gmail.com\ncustomer2@yahoo.com\ncustomer3@outlook.com"}
          hint="One address per line — commas and semicolons work too."
        />

        <Divider sx={{ my: 3.4 }} />

        <Box sx={{ display: "flex", alignItems: "center", gap: 0.9, mb: 1.1 }}>
          <OutboxRoundedIcon sx={{ fontSize: "1rem", color: tokens.textMuted }} />
          <Typography variant="overline">From</Typography>
        </Box>
        <TextField
          fullWidth
          type="email"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          placeholder={status?.defaultSender || "you@example.com"}
          error={fromInvalid}
          helperText={
            fromInvalid
              ? "Enter a full email address, e.g. info@example.com"
              : "The address recipients see and reply to. Leave empty to use the default."
          }
        />

        <Box sx={{ display: "flex", alignItems: "center", gap: 0.9, mt: 3, mb: 1.1 }}>
          <SubjectRoundedIcon sx={{ fontSize: "1rem", color: tokens.textMuted }} />
          <Typography variant="overline">Subject</Typography>
        </Box>
        <TextField
          required
          fullWidth
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          placeholder="What the email is about…"
        />

        <Box sx={{ display: "flex", alignItems: "center", gap: 0.9, mt: 3, mb: 1.1 }}>
          <ChatBubbleRoundedIcon sx={{ fontSize: "1rem", color: tokens.textMuted }} />
          <Typography variant="overline">Message</Typography>
        </Box>
        <TextField
          fullWidth
          multiline
          rows={6}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder="Type the email your recipients will receive…"
        />
        <Typography sx={{ mt: 0.9, fontSize: "0.76rem", color: tokens.textMuted }}>
          {message.length} characters
        </Typography>

        <Divider sx={{ my: 3.4 }} />

        <AttachmentsInput
          files={files}
          onChange={setFiles}
          accent={ACCENT}
          hint="Images, PDFs, anything — all attached to the same email."
        />

        {/* ---- send summary ---- */}
        <Box
          sx={{
            mt: 3.4,
            p: 2,
            borderRadius: "13px",
            background: `${ACCENT}14`,
            border: `1px solid ${ACCENT}38`,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 2,
            flexWrap: "wrap",
          }}
        >
          <Typography sx={{ fontSize: "0.86rem", color: tokens.textSecondary }}>
            Ready to email{" "}
            <Box component="span" sx={{ color: ACCENT, fontWeight: 700 }}>
              {emails.length}
            </Box>{" "}
            unique address(es)
            {sender && (
              <>
                {" "}from{" "}
                <Box component="span" sx={{ color: tokens.textPrimary }}>
                  {sender}
                </Box>
              </>
            )}
          </Typography>
          {emails.length > 1 && (
            <Typography sx={{ fontSize: "0.76rem", color: tokens.textMuted }}>
              About {estimateRange(emails.length, EMAIL_DELAY_S, EMAIL_DELAY_S)}
            </Typography>
          )}
        </Box>

        <SubmitButton
          loading={mutation.isLoading}
          disabled={
            !emails.length ||
            !subject.trim() ||
            fromInvalid ||
            (!message.trim() && files.length === 0) ||
            status?.configured === false
          }
        >
          Email {emails.length || 0} recipient(s)
        </SubmitButton>

        {jobId && <JobProgress jobId={jobId} />}
      </GlassCard>
    </PageShell>
  );
}

export default BulkEmailPage;
