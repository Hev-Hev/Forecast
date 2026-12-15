/* Public Forecast connection.
   Supabase → Project Settings → API
     url     = Project URL. The host must stay tsavdnbjqbjshvuccykg.supabase.co.
               index.html allows only that host in connect-src.
     anonKey = anon public key
   The live site is https://forcast.romans8.net.
   Never put the service_role key here. */
window.FORECAST_CONFIG = {
  url: "https://tsavdnbjqbjshvuccykg.supabase.co",
  anonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRzYXZkbmJqcWJqc2h2dWNjeWtnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcxMTg2OTAsImV4cCI6MjExMjY5NDY5MH0.mCGUKgx8OiIJbgBKgGuyagGguDNcWTP0nVx4LYuAHaY"
};
