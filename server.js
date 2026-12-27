
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(helmet({
  contentSecurityPolicy: false
}));

app.use(cors({
  origin: process.env.FRONTEND_URL || true,
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));

app.use(express.json({ limit: "1mb" }));

// Supabase connection
const supabase = createClient(
  process.env.SUPABASE_URL || "",
  process.env.SUPABASE_SERVICE_ROLE_KEY || "",
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

// Mux configuration
const MUX_TOKEN_ID = process.env.MUX_TOKEN_ID;
const MUX_TOKEN_SECRET = process.env.MUX_TOKEN_SECRET;

// Check configuration
function checkConfiguration() {
  const required = [
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "MUX_TOKEN_ID",
    "MUX_TOKEN_SECRET"
  ];

  return required.filter(key => !process.env[key]);
}

// Authentication middleware
async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || "";

    if (!header.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Authentication required."
      });
    }

    const token = header.slice(7);

    const { data, error } = await supabase.auth.getUser(token);

    if (error || !data.user) {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired session."
      });
    }

    req.user = data.user;
    next();

  } catch (error) {
    console.error("Authentication error:", error.message);

    res.status(500).json({
      success: false,
      message: "Authentication failed."
    });
  }
}

// Health check
app.get("/api/health", (req, res) => {
  const missing = checkConfiguration();

  res.json({
    success: true,
    app: "JickTok",
    message: "JickTok API is running.",
    configured: missing.length === 0,
    missingEnvironmentVariables: missing
  });
});

// Create secure Mux direct upload
app.post("/api/videos/upload-url", authenticate, async (req, res) => {
  try {
    if (!MUX_TOKEN_ID || !MUX_TOKEN_SECRET) {
      return res.status(503).json({
        success: false,
        message: "Video hosting is not configured."
      });
    }

    const caption = String(req.body.caption || "").trim();

    if (caption.length > 2200) {
      return res.status(400).json({
        success: false,
        message: "Caption is too long."
      });
    }

    const videoId = crypto.randomUUID();

    // Create a database record first
    const { error: insertError } = await supabase
      .from("videos")
      .insert({
        id: videoId,
        user_id: req.user.id,
        caption: caption,
        status: "waiting_for_upload"
      });

    if (insertError) {
      console.error("Video database error:", insertError.message);

      return res.status(500).json({
        success: false,
        message: "Could not create video record. Check the videos table."
      });
    }

    const origin = process.env.FRONTEND_URL || req.headers.origin;

    if (!origin) {
      return res.status(400).json({
        success: false,
        message: "Frontend origin is required."
      });
    }

    // Create Mux upload using server credentials
    const response = await fetch(
      "https://api.mux.com/video/v1/uploads",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization":
            "Basic " +
            Buffer.from(
              `${MUX_TOKEN_ID}:${MUX_TOKEN_SECRET}`
            ).toString("base64")
        },
        body: JSON.stringify({
          cors_origin: origin,
          timeout: 3600,
          new_asset_settings: {
            playback_policies: ["public"],
            video_quality: "basic",
            passthrough: videoId,
            meta: {
              external_id: videoId,
              creator_id: req.user.id
            }
          }
        })
      }
    );

    const result = await response.json();

    if (!response.ok) {
      console.error("Mux upload error:", result);

      await supabase
        .from("videos")
        .delete()
        .eq("id", videoId);

      return res.status(502).json({
        success: false,
        message: "Mux could not create the upload."
      });
    }

    const upload = result.data;

    // Save Mux upload ID
    const { error: updateError } = await supabase
      .from("videos")
      .update({
        upload_id: upload.id,
        status: "waiting_for_upload"
      })
      .eq("id", videoId)
      .eq("user_id", req.user.id);

    if (updateError) {
      console.error("Upload record update error:", updateError.message);

      return res.status(500).json({
        success: false,
        message: "Upload created but database update failed."
      });
    }

    res.status(201).json({
      success: true,
      message: "Video upload URL created.",
      videoId: videoId,
      uploadId: upload.id,
      uploadUrl: upload.url
    });

  } catch (error) {
    console.error("Upload error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to create video upload."
    });
  }
});

// Get a user's own videos
app.get("/api/videos/my-videos", authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("videos")
      .select("*")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    res.json({
      success: true,
      videos: data
    });

  } catch (error) {
    console.error("Videos error:", error.message);

    res.status(500).json({
      success: false,
      message: "Could not retrieve videos."
    });
  }
});

// Serve frontend
app.use(express.static("public"));

app.get("/", (req, res) => {
  res.sendFile(
    require("path").join(__dirname, "public", "index.html")
  );
});

// Start server
app.listen(PORT, () => {
  console.log(`JickTok API running on port ${PORT}`);

  const missing = checkConfiguration();

  if (missing.length) {
    console.log(
      "Missing environment variables:",
      missing.join(", ")
    );
  } else {
    console.log("JickTok services configured.");
  }
});
