import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import AppLayout from "./layouts/AppLayout";
import Assistant from "./pages/Assistant";
import { Audit, Config } from "./pages/Admin";
import Behaviour from "./pages/Behaviour";
import Login from "./pages/Login";
import Overview from "./pages/Overview";
import PolicyGenerator from "./pages/PolicyGenerator";
import PolicyManagement from "./pages/PolicyManagement";
import Recommendations from "./pages/Recommendations";
import Simulation from "./pages/Simulation";
import WorkloadDetail from "./pages/WorkloadDetail";
import Workloads from "./pages/Workloads";
import "./index.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route element={<AppLayout />}>
          <Route index element={<Overview />} />
          <Route path="workloads" element={<Workloads />} />
          <Route path="workloads/:id" element={<WorkloadDetail />} />
          <Route path="behaviour" element={<Behaviour />} />
          <Route path="recommendations" element={<Recommendations />} />
          <Route path="generator" element={<PolicyGenerator />} />
          <Route path="simulation" element={<Simulation />} />
          <Route path="policies" element={<PolicyManagement />} />
          <Route path="assistant" element={<Assistant />} />
          <Route path="audit" element={<Audit />} />
          <Route path="config" element={<Config />} />
        </Route>
      </Routes>
    </BrowserRouter>
  </React.StrictMode>,
);
