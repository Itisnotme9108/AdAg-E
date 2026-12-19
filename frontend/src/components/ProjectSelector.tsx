import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useAuth } from "../app/AuthContext";
import { Select } from "./ui/Primitives";
import { projectsApi } from "../services/api/endpoints";

export function ProjectSelector({
  value,
  onChange,
  includeAllOption = false,
  label = "Project"
}: {
  value: string;
  onChange: (projectId: string) => void;
  includeAllOption?: boolean;
  label?: string;
}) {
  const { token, selectedProjectId, setSelectedProjectId } = useAuth();
  const projectsQuery = useQuery({
    queryKey: ["projects"],
    queryFn: () => projectsApi.list(token!),
    enabled: Boolean(token)
  });

  const projects = projectsQuery.data ?? [];

  useEffect(() => {
    if (includeAllOption) return;
    if (!value && projects.length > 0) {
      const preferred =
        selectedProjectId && projects.some((p) => p.id === selectedProjectId)
          ? selectedProjectId
          : projects[0].id;
      onChange(preferred);
      setSelectedProjectId(preferred);
    }
  }, [includeAllOption, value, projects, selectedProjectId, onChange, setSelectedProjectId]);

  return (
    <Select
      label={label}
      value={value}
      onChange={(e) => {
        onChange(e.target.value);
        if (e.target.value) {
          setSelectedProjectId(e.target.value);
        }
      }}
      disabled={projectsQuery.isLoading}
    >
      {includeAllOption && <option value="">All Projects</option>}
      {!includeAllOption && projects.length === 0 && (
        <option value="">No projects available</option>
      )}
      {projects.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name} ({p.app_id})
        </option>
      ))}
    </Select>
  );
}
